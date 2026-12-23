import type { BucketBase, BucketMultipart, BucketPart } from '@leyyo/bucket';
import { logger, ServiceUnavailableError } from '@leyyo/core';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { claimKeeper } from './claim-keeper.ts';
import { ChunkedUploadBusyError } from './errors/chunked-upload-busy.error.ts';
import { ChunkedUploadCorruptError } from './errors/chunked-upload-corrupt.error.ts';
import { ChunkedUploadNotFoundError } from './errors/chunked-upload-not-found.error.ts';
import { StallDeadline } from './stall-deadline.ts';
import type { ChunkPart, ChunkedUploadMultipart, ChunkedUploadRecord } from './store.ts';

const log = logger.named('leyyo.file.chunked.PartCutter');

/** The smallest part of native parts, also where the driver takes smaller ones (Azure, GCS). */
const MIN_PART_BYTES = 5 * 1024 * 1024;
/** Parts are whole MiB. */
const MIB = 1024 * 1024;
/**
 * The error of a multipart call on an upload that is gone, by its name: `@leyyo/bucket` is an
 * optional peer, never loaded here.
 */
const GONE = 'BucketObjectNotFoundError';

/** The object of an assembled upload: its size and first bytes, for the probe. */
interface AssembledObject {
  readonly sizeBytes: number;
  readonly head: Uint8Array;
}

/**
 * The native parts of chunked uploads: the chunks of an upload whose target bucket has multipart
 * uploads go to it as parts of one fixed size while they arrive, so the store holds at most a part
 * of them, and the completion only writes the rest as the last part and puts the parts together.
 */
class PartCutter {
  private readonly _writes = new WeakMap<
    ChunkedUploader,
    Map<string, Promise<readonly ChunkPart[]>>
  >();
  /**
   * The part writes left behind at a stall that have not settled yet, by upload id and part
   * number: a later cut of the pod waits for one before it writes that number again, so the late
   * write never lands over the part (and the entity tag) kept in the store.
   */
  private readonly _lateWrites = new WeakMap<ChunkedUploader, Map<string, Promise<void>>>();

  private _openWrites(uploader: ChunkedUploader): Map<string, Promise<readonly ChunkPart[]>> {
    let writes = this._writes.get(uploader);
    if (writes === undefined) {
      writes = new Map();
      this._writes.set(uploader, writes);
    }
    return writes;
  }

  private _startCut(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
    options: { readonly isLast: boolean; readonly deadline: StallDeadline },
  ): Promise<readonly ChunkPart[]> | undefined {
    const writes = this._openWrites(uploader);
    if (writes.has(record.id)) {
      return undefined;
    }
    const running = Promise.resolve()
      .then(() => this.cut(uploader, record, multipart, options))
      .finally(() => {
        writes.delete(record.id);
      });
    writes.set(record.id, running);
    return running;
  }

  /**
   * Cancellation ends the caller's wait. The slot belongs to the cut until it settles; the cut is
   * bound to its own deadline, so a hung read or part write releases it at its stall.
   */
  private async _wait(
    running: Promise<readonly ChunkPart[]>,
    signal: AbortSignal,
  ): Promise<readonly ChunkPart[]> {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const cancel = (): void => {
      cancelled.reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await Promise.race([running, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  private async _finalCut(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
    deadline: StallDeadline,
  ): Promise<readonly ChunkPart[]> {
    const { signal } = deadline;
    const writes = this._openWrites(uploader);
    for (;;) {
      signal.throwIfAborted();
      const running = writes.get(record.id);
      if (running === undefined) {
        const started = this._startCut(uploader, record, multipart, { isLast: true, deadline });
        if (started !== undefined) {
          return this._wait(started, signal);
        }
      } else {
        // After an early write failed, retry the same bytes from the store.
        await this._wait(running, signal).catch(() => undefined);
      }
    }
  }

  /**
   * The size of the parts of an upload of `lengthBytes` to the bucket, or `undefined` when its
   * chunks are put together at the end: a bucket without multipart uploads, or a file that fits in
   * one part. The size is the bucket's smallest part (5 MiB at least), larger when the most parts
   * of the bucket would not hold the file, in whole MiB; one size for every part but the last, as
   * R2 needs.
   */
  partBytesOf(bucket: BucketBase, lengthBytes: number): number | undefined {
    if (!bucket.hasMultipart) {
      return undefined;
    }
    const { minPartBytes, maxPartBytes, maxParts } = bucket.partLimits;
    const needed = Math.max(minPartBytes, MIN_PART_BYTES, Math.ceil(lengthBytes / maxParts));
    const size = Math.ceil(needed / MIB) * MIB;
    if (size > maxPartBytes || lengthBytes <= size) {
      return undefined;
    }
    return size;
  }

  /**
   * Writes the full parts the store holds the chunks of to the bucket, each kept in the store with
   * its chunks dropped; with `isLast` the rest too, as the last part. Gives every part, by number.
   * Each part read and written renews `deadline`; a read or a part write that stalls past it is
   * left behind and the cut fails with the deadline's reason (`putPart` takes no signal, so a late
   * write of that part may still land; the cursor check below keeps it out of a later part, and a
   * cut of the same pod waits for it, at most half the lease, before it writes that number again;
   * a write still hung after that, or one of another pod, may still land over the part).
   */
  async cut(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
    options: { readonly isLast: boolean; readonly deadline: StallDeadline },
  ): Promise<readonly ChunkPart[]> {
    const { isLast, deadline } = options;
    const { signal } = deadline;
    const { store } = uploader;
    let parts = [...(await store.parts(record.id))];
    let doneBytes = parts.reduce((sum, p) => sum + p.sizeBytes, 0);
    const upload: BucketMultipart = { key: multipart.key, uploadId: multipart.uploadId };
    for (;;) {
      const left = record.offsetBytes - doneBytes;
      if (left <= 0 || (left < multipart.partBytes && !isLast)) {
        return parts;
      }
      const size = Math.min(left, multipart.partBytes);
      signal.throwIfAborted();
      const reading = await deadline
        .bound(this._read(uploader, record.id, { fromBytes: doneBytes, size }, signal))
        .then(
          (bytes) => ({ kind: 'read' as const, bytes }),
          (error: unknown) => ({ kind: 'failed' as const, error }),
        );
      signal.throwIfAborted();
      deadline.renew();
      // Another cutter can keep a part and drop its chunks during the read. In that case the
      // iterator can fail or begin at the next part, so discard this read before writing to the bucket.
      const current = await store.parts(record.id);
      if (current.length > parts.length) {
        parts = [...current];
        doneBytes = parts.reduce((sum, part) => sum + part.sizeBytes, 0);
        continue;
      }
      if (reading.kind === 'failed') {
        throw reading.error;
      }
      const partNumber = parts.length + 1;
      await this._settleLate(uploader, `${record.id}:${String(partNumber)}`, deadline);
      signal.throwIfAborted();
      const written = await this._putPart(
        uploader,
        { upload, partNumber, bytes: reading.bytes, lateKey: `${record.id}:${String(partNumber)}` },
        deadline,
      );
      signal.throwIfAborted();
      const part: ChunkPart = { ...written, endBytes: doneBytes + size };
      await store.keepPart(record.id, part);
      parts.push(part);
      doneBytes += size;
      deadline.renew();
    }
  }

  /**
   * Writes the full parts after a chunk was appended; a failure is logged, not thrown: the chunk is
   * kept, and the next chunk or the completion writes the part again.
   */
  async cutQuietly(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
  ): Promise<void> {
    const deadline = new StallDeadline(uploader.settings.completionLeaseMs);
    const started = this._startCut(uploader, record, multipart, { isLast: false, deadline });
    if (started === undefined) {
      deadline.stop();
      return;
    }
    try {
      await this._wait(started, deadline.signal);
    } catch (e) {
      log.warn('a part of a chunked upload could not be written; the next chunk tries again', {
        uploader: uploader.name,
        error: e,
      });
    } finally {
      deadline.stop();
    }
  }

  /**
   * Puts the parts of an upload together into its object: writes the rest as the last part, marks
   * the upload assembled, then completes the multipart upload. A completion that ran before (its
   * handler failed, or its call stopped) finds the multipart upload gone and takes the object as
   * it is when its size is the upload's.
   * @throws {ChunkedUploadNotFoundError} when the multipart upload is gone before its completion,
   * or neither it nor its object is there after one: the upload cannot complete.
   */
  async assemble(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
    options: { readonly headBytes: number; readonly deadline: StallDeadline },
  ): Promise<AssembledObject> {
    const { headBytes, deadline } = options;
    const { signal } = deadline;
    const bucket = uploader.target;
    const upload: BucketMultipart = { key: multipart.key, uploadId: multipart.uploadId };
    try {
      const parts = await this._finalCut(uploader, record, multipart, deadline);
      signal.throwIfAborted();
      const marked: unknown = await uploader.store.markAssembled(record.id, record.completionClaim);
      if (!claimKeeper.checked(uploader, 'markAssembled', marked)) {
        throw new ChunkedUploadBusyError();
      }
      signal.throwIfAborted();
      await bucket.completeMultipart(
        upload,
        parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag, sizeBytes: p.sizeBytes })),
      );
      deadline.renew();
    } catch (e) {
      if (!this._isGone(e)) {
        throw e;
      }
      if (multipart.isAssembled !== true) {
        // The multipart upload is gone before its completion (a rule of the storage removed it).
        throw new ChunkedUploadNotFoundError();
      }
    }
    signal.throwIfAborted();
    let object: AssembledObject;
    try {
      object = await this._head(bucket, multipart.key, headBytes, signal);
    } catch (e) {
      if (!this._isGone(e)) {
        throw e;
      }
      if (multipart.isAssembled === true) {
        // A previous completion may still reach the bucket. Keep the upload retryable.
        throw ServiceUnavailableError.from(e, { op: 'completeMultipart' });
      }
      throw new ChunkedUploadNotFoundError();
    }
    if (object.sizeBytes !== record.lengthBytes) {
      throw new ChunkedUploadCorruptError({ lengthBytes: record.lengthBytes });
    }
    return object;
  }

  /**
   * Aborts the named multipart upload. Expiry and termination cannot prove which upload wrote
   * the object at a shared key, so only a caller rejecting its confirmed write asks to delete it.
   */
  async discard(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord | undefined,
    confirmedObject = false,
  ): Promise<void> {
    const multipart = record?.multipart;
    if (record === undefined || multipart === undefined || record.state === 'done') {
      return;
    }
    try {
      const bucket = uploader.target;
      await bucket.abortMultipart({ key: multipart.key, uploadId: multipart.uploadId });
      if (confirmedObject) {
        await bucket.delete(multipart.key);
      }
    } catch (e) {
      log.warn('the parts of a removed chunked upload could not be given up', {
        uploader: uploader.name,
        error: e,
      });
    }
    if (!confirmedObject && multipart.isAssembled === true) {
      log.warn('the object of an unconfirmed multipart completion was left in storage', {
        uploader: uploader.name,
        upload: record.id,
      });
    }
  }

  /**
   * Writes a part, bound to the deadline; a write left behind at the stall is kept as a late write
   * until it settles.
   */
  private async _putPart(
    uploader: ChunkedUploader,
    part: {
      readonly upload: BucketMultipart;
      readonly partNumber: number;
      readonly bytes: Uint8Array;
      readonly lateKey: string;
    },
    deadline: StallDeadline,
  ): Promise<BucketPart> {
    // A property: the callback below sets it.
    const state: { isSettled: boolean } = { isSettled: false };
    const putting = Promise.resolve()
      .then(() => uploader.target.putPart(part.upload, part.partNumber, part.bytes))
      .finally(() => {
        state.isSettled = true;
      });
    try {
      return await deadline.bound(putting);
    } catch (e) {
      if (!state.isSettled) {
        this._keepLate(uploader, part.lateKey, putting);
      }
      throw e;
    }
  }

  /** Keeps a part write left behind until it settles. */
  private _keepLate(uploader: ChunkedUploader, key: string, putting: Promise<unknown>): void {
    let late = this._lateWrites.get(uploader);
    if (late === undefined) {
      late = new Map();
      this._lateWrites.set(uploader, late);
    }
    const writes = late;
    const settled: Promise<void> = putting
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (writes.get(key) === settled) {
          writes.delete(key);
        }
      });
    writes.set(key, settled);
  }

  /**
   * Waits for a late write of the same part number, at most half the lease: a slow write that
   * settles is never overwritten by a later one; a write still hung by then is given up on, so it
   * never blocks the upload (its late landing is the rest of the risk, see `cut`).
   */
  private async _settleLate(
    uploader: ChunkedUploader,
    key: string,
    deadline: StallDeadline,
  ): Promise<void> {
    const late = this._lateWrites.get(uploader)?.get(key);
    if (late === undefined) {
      return;
    }
    const waited = Promise.withResolvers<undefined>();
    const timer = setTimeout(
      () => {
        waited.resolve(undefined);
      },
      Math.max(1, Math.floor(uploader.settings.completionLeaseMs / 2)),
    );
    timer.unref();
    try {
      await deadline.bound(Promise.race([late, waited.promise]));
    } finally {
      clearTimeout(timer);
    }
    deadline.renew();
  }

  /** `size` bytes of the chunks of an upload from `fromBytes`, as one part. */
  private async _read(
    uploader: ChunkedUploader,
    id: string,
    range: { readonly fromBytes: number; readonly size: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const { fromBytes, size } = range;
    const { store } = uploader;
    const bytes = new Uint8Array(size);
    if (store.read !== undefined) {
      // Straight into the part: no buffer per piece, no copy (file-236).
      const read = await store.read(id, fromBytes, bytes);
      signal?.throwIfAborted();
      if (read === size) {
        return bytes;
      }
      throw new ChunkedUploadNotFoundError();
    }
    let filled = 0;
    for await (const chunk of store.chunks(id, fromBytes)) {
      signal?.throwIfAborted();
      const take = chunk.subarray(0, size - filled);
      bytes.set(take, filled);
      filled += take.length;
      if (filled === size) {
        return bytes;
      }
    }
    // The chunks of the part are gone: the upload cannot complete.
    throw new ChunkedUploadNotFoundError();
  }

  /** Whether an error of the bucket says the multipart upload or the object is gone. */
  private _isGone(e: unknown): boolean {
    return e instanceof Error && e.name === GONE;
  }

  /** The size and the first `headBytes` of an object, by a ranged read. */
  private async _head(
    bucket: BucketBase,
    key: string,
    headBytes: number,
    signal: AbortSignal,
  ): Promise<AssembledObject> {
    const object = await bucket.get(key, { range: { start: 0, end: headBytes - 1 } });
    const reader = object.body.getReader();
    const head = new Uint8Array(headBytes);
    let filled = 0;
    let ended = false;
    const cancel = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) {
        cancel();
        signal.throwIfAborted();
      }
      while (filled < head.length) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) {
          ended = true;
          break;
        }
        const prefix = chunk.value.subarray(0, head.length - filled);
        head.set(prefix, filled);
        filled += prefix.length;
      }
      return { sizeBytes: object.info.size, head: head.subarray(0, filled) };
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!ended && !signal.aborted) {
        cancel();
      }
      reader.releaseLock();
    }
  }
}

/** The native parts of chunked uploads. */
export const partCutter = new PartCutter();
