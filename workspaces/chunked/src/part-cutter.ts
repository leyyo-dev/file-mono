import type { BucketBase, BucketMultipart, BucketPart } from '@leyyo/bucket';
import { logger, ServiceUnavailableError } from '@leyyo/core';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { claimKeeper } from './claim-keeper.ts';
import { ChunkedUploadBusyError } from './errors/chunked-upload-busy.error.ts';
import { ChunkedUploadCorruptError } from './errors/chunked-upload-corrupt.error.ts';
import { ChunkedUploadNotFoundError } from './errors/chunked-upload-not-found.error.ts';
import { StallDeadline } from './stall-deadline.ts';
import { stagedKey } from './staged-key.ts';
import type { ChunkPart, ChunkedUploadMultipart, ChunkedUploadRecord } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('PartCutter'));

/** The smallest part of native parts, also where the driver takes smaller ones (Azure, GCS). */
const MIN_PART_BYTES = 5 * 1024 * 1024;
/** Parts are whole MiB. */
const MIB = 1024 * 1024;
/**
 * How long the part buffer of an upload waits for its next part before it is given up: an upload
 * whose client went holds no part of memory until it expires.
 */
const PART_BUFFER_IDLE_MS = 5000;
/**
 * The error of a multipart call on an upload that is gone, by its name: `@leyyo/bucket` is an
 * optional peer, never loaded here.
 */
const GONE = 'BucketObjectNotFoundError';

/** The part buffer an upload keeps between two of its parts, and the timer that gives it up. */
interface KeptBuffer {
  readonly bytes: Uint8Array;
  readonly timer: NodeJS.Timeout;
}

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
  /**
   * The part buffer of every upload between two of its parts, by upload id (file-236): a part is
   * read into it and handed to `putPart`, which keeps no reference to the bytes once it settles
   * (`@leyyo/bucket` 2.0.50), so the next part of the upload fills it again. A buffer is here only
   * while no part uses it: a cut takes it out and puts it back after a part write that succeeded,
   * so it is never the buffer of two parts, or of two uploads, at once. After anything else (a
   * read or a write that failed, or was left behind at a stall and may still touch the bytes) it
   * is not put back, and the next part gets a new one.
   */
  private readonly _buffers = new WeakMap<ChunkedUploader, Map<string, KeptBuffer>>();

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
   * left behind and the cut fails with the deadline's reason, and `putPart` gets its signal, so the
   * request is cut. A write the storage had already taken may still land; the cursor check below
   * keeps it out of a later part, and a cut of the same pod waits for a driver that has not let go
   * yet, at most half the lease, before it writes that number again.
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
    for (;;) {
      const left = record.offsetBytes - doneBytes;
      if (left <= 0 || (left < multipart.partBytes && !isLast)) {
        if (isLast) {
          // The last part is written: the upload needs its buffer no more.
          this._dropBuffer(uploader, record.id);
        }
        return parts;
      }
      const size = Math.min(left, multipart.partBytes);
      signal.throwIfAborted();
      const buffer = this.takeBuffer(uploader, record.id, {
        size,
        partBytes: multipart.partBytes,
      });
      const into = buffer.length === size ? buffer : buffer.subarray(0, size);
      const reading = await deadline
        .bound(this.read(uploader, record.id, { fromBytes: doneBytes, into }, signal))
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
        if (reading.kind === 'read') {
          // The read settled and nothing was handed to the bucket: the buffer is free again.
          this.keepBuffer(uploader, record.id, buffer, multipart.partBytes);
        }
        continue;
      }
      if (reading.kind === 'failed') {
        throw reading.error;
      }
      const partNumber = parts.length + 1;
      const written = await this.writePart(
        uploader,
        { id: record.id, multipart, partNumber, bytes: reading.bytes },
        deadline,
      );
      // The write settled, so the bucket has let go of the bytes: the next part may fill them.
      this.keepBuffer(uploader, record.id, buffer, multipart.partBytes);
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
        { signal },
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
   * the object at a shared key, so only a caller rejecting its confirmed write asks to delete it;
   * a staged object (`stagedKey`) is the upload's own and always goes.
   */
  async discard(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord | undefined,
    confirmedObject = false,
  ): Promise<void> {
    const multipart = record?.multipart;
    if (record !== undefined) {
      this._dropBuffer(uploader, record.id);
    }
    if (record === undefined || multipart === undefined || record.state === 'done') {
      return;
    }
    const canDelete = confirmedObject || stagedKey.isStaged(multipart.key);
    try {
      const bucket = uploader.target;
      await bucket.abortMultipart({ key: multipart.key, uploadId: multipart.uploadId });
      if (canDelete) {
        await bucket.delete(multipart.key);
      }
    } catch (e) {
      log.warn('the parts of a removed chunked upload could not be given up', {
        uploader: uploader.name,
        error: e,
      });
    }
    if (!canDelete && multipart.isAssembled === true) {
      log.warn('the object of an unconfirmed multipart completion was left in storage', {
        uploader: uploader.name,
        upload: record.id,
      });
    }
  }

  /**
   * Writes a part to the bucket, bound to the deadline, once a write of the same number left behind
   * at a stall has settled.
   */
  async writePart(
    uploader: ChunkedUploader,
    part: {
      readonly id: string;
      readonly multipart: ChunkedUploadMultipart;
      readonly partNumber: number;
      readonly bytes: Uint8Array;
    },
    deadline: StallDeadline,
  ): Promise<BucketPart> {
    const { multipart, partNumber, bytes } = part;
    const upload: BucketMultipart = { key: multipart.key, uploadId: multipart.uploadId };
    const lateKey = `${part.id}:${String(partNumber)}`;
    await this._settleLate(uploader, lateKey, deadline);
    deadline.signal.throwIfAborted();
    return this._putPart(uploader, { upload, partNumber, bytes, lateKey }, deadline);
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
      .then(() =>
        uploader.target.putPart(part.upload, part.partNumber, part.bytes, {
          signal: deadline.signal,
        }),
      )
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

  /**
   * The buffer of the next part of an upload, taken out of its slot: the one the upload kept, or
   * a new one. Only a whole part makes a buffer worth keeping; a last part with none kept gets one
   * of its own size.
   */
  takeBuffer(
    uploader: ChunkedUploader,
    id: string,
    sizes: { readonly size: number; readonly partBytes: number },
  ): Uint8Array {
    const kept = this._buffers.get(uploader)?.get(id);
    this._dropBuffer(uploader, id);
    if (kept?.bytes.length === sizes.partBytes) {
      return kept.bytes;
    }
    return new Uint8Array(sizes.size);
  }

  /** Keeps the buffer of an upload for its next part, until the upload is idle. */
  keepBuffer(uploader: ChunkedUploader, id: string, bytes: Uint8Array, partBytes: number): void {
    if (bytes.length !== partBytes) {
      return;
    }
    let slots = this._buffers.get(uploader);
    if (slots === undefined) {
      slots = new Map();
      this._buffers.set(uploader, slots);
    }
    this._dropBuffer(uploader, id);
    const timer = setTimeout(() => {
      this._dropBuffer(uploader, id);
    }, PART_BUFFER_IDLE_MS);
    timer.unref();
    slots.set(id, { bytes, timer });
  }

  /** Gives up the kept buffer of an upload, if any. */
  private _dropBuffer(uploader: ChunkedUploader, id: string): void {
    const slots = this._buffers.get(uploader);
    const kept = slots?.get(id);
    if (kept !== undefined) {
      clearTimeout(kept.timer);
      slots?.delete(id);
    }
  }

  /** The chunks of an upload from `fromBytes`, read into `into` until it is full, as one part. */
  async read(
    uploader: ChunkedUploader,
    id: string,
    range: { readonly fromBytes: number; readonly into: Uint8Array },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const { fromBytes, into: bytes } = range;
    const size = bytes.length;
    const { store } = uploader;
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
