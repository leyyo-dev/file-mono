import type { BucketBase, BucketMultipart } from '@leyyo/bucket';
import { logger } from '@leyyo/core';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { ChunkedUploadNotFoundError } from './errors/chunked-upload-not-found.error.ts';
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
   */
  async cut(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
    isLast: boolean,
  ): Promise<readonly ChunkPart[]> {
    const { store } = uploader;
    const parts = [...(await store.parts(record.id))];
    let doneBytes = parts.reduce((sum, p) => sum + p.sizeBytes, 0);
    const upload: BucketMultipart = { key: multipart.key, uploadId: multipart.uploadId };
    for (;;) {
      const left = record.offsetBytes - doneBytes;
      if (left <= 0 || (left < multipart.partBytes && !isLast)) {
        return parts;
      }
      const size = Math.min(left, multipart.partBytes);
      const bytes = await this._read(uploader, record.id, doneBytes, size);
      const written = await uploader.target.putPart(upload, parts.length + 1, bytes);
      const part: ChunkPart = { ...written, endBytes: doneBytes + size };
      await store.keepPart(record.id, part);
      parts.push(part);
      doneBytes += size;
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
    try {
      await this.cut(uploader, record, multipart, false);
    } catch (e) {
      log.warn('a part of a chunked upload could not be written; the next chunk tries again', {
        uploader: uploader.name,
        error: e,
      });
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
    headBytes: number,
  ): Promise<AssembledObject> {
    const bucket = uploader.target;
    const upload: BucketMultipart = { key: multipart.key, uploadId: multipart.uploadId };
    try {
      const parts = await this.cut(uploader, record, multipart, true);
      if (multipart.isAssembled !== true) {
        await uploader.store.markAssembled(record.id);
      }
      await bucket.completeMultipart(
        upload,
        parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag, sizeBytes: p.sizeBytes })),
      );
    } catch (e) {
      if (!this._isGone(e)) {
        throw e;
      }
      if (multipart.isAssembled !== true) {
        // The multipart upload is gone before its completion (a rule of the storage removed it).
        throw new ChunkedUploadNotFoundError();
      }
    }
    let object: AssembledObject;
    try {
      object = await this._head(bucket, multipart.key, headBytes);
    } catch (e) {
      throw this._isGone(e) ? new ChunkedUploadNotFoundError() : e;
    }
    if (object.sizeBytes !== record.lengthBytes) {
      throw new ChunkedUploadNotFoundError();
    }
    return object;
  }

  /**
   * Gives up the multipart upload of an upload that is removed before it is done: aborts it, and
   * deletes its object once assembled. A failure is logged, not thrown; the storage removes the
   * parts of an upload left open by its own rule.
   */
  async discard(uploader: ChunkedUploader, record: ChunkedUploadRecord | undefined): Promise<void> {
    const multipart = record?.multipart;
    if (record === undefined || multipart === undefined || record.state === 'done') {
      return;
    }
    try {
      const bucket = uploader.target;
      await bucket.abortMultipart({ key: multipart.key, uploadId: multipart.uploadId });
      if (multipart.isAssembled === true) {
        await bucket.delete(multipart.key);
      }
    } catch (e) {
      log.warn('the parts of a removed chunked upload could not be given up', {
        uploader: uploader.name,
        error: e,
      });
    }
  }

  /** `size` bytes of the chunks of an upload from `fromBytes`, as one part. */
  private async _read(
    uploader: ChunkedUploader,
    id: string,
    fromBytes: number,
    size: number,
  ): Promise<Uint8Array> {
    const bytes = new Uint8Array(size);
    let filled = 0;
    for await (const chunk of uploader.store.chunks(id, fromBytes)) {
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
  ): Promise<AssembledObject> {
    const object = await bucket.get(key, { range: { start: 0, end: headBytes - 1 } });
    const parts: Uint8Array[] = [];
    for await (const chunk of object.body) {
      parts.push(chunk);
    }
    return {
      sizeBytes: object.info.size,
      head: new Uint8Array(Buffer.concat(parts)).subarray(0, headBytes),
    };
  }
}

/** The native parts of chunked uploads. */
export const partCutter = new PartCutter();
