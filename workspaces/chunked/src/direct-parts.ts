import type { ChunkDigest } from './chunk-digest.ts';
import { logger } from '@leyyo/core';
import type { BucketPart } from '@leyyo/bucket';
import { ChunkSource } from './chunk-source.ts';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { partCutter } from './part-cutter.ts';
import { StallDeadline } from './stall-deadline.ts';
import type { ChunkedUploadMultipart, ChunkedUploadRecord } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('DirectParts'));

/**
 * How long the bytes of a part may gather in memory while the store could write them as they
 * arrive (`appendStream`): a client slower than a part in this time goes to the store, so a kill
 * loses at most this much of what it sent and a slow client holds no part of memory.
 */
const GATHER_MS = 1000;
/**
 * How long a part may take to reach the bucket before its bytes go to the store instead, for each
 * started 64 MiB of it: `HEAD` and the next chunk of the upload wait for the part.
 */
const PUT_MS = 30_000;
const PUT_BYTES = 64 * 1024 * 1024;

/** A chunk at the offset of its upload: its declared size and its bytes as they arrive. */
interface DirectChunk {
  readonly startBytes: number;
  readonly sizeBytes: number;
  readonly stream: AsyncIterable<Uint8Array>;
  /** The new expiry of the upload, epoch milliseconds. */
  readonly expiresAtMs: number;
}

/** What became of a chunk whose parts went straight to the bucket. */
type DirectWritten =
  | {
      /** Another call moved the offset or removed the upload; the chunk was read to its end. */
      readonly kind: 'lost';
      readonly sizeBytes: number;
      readonly digest: string;
    }
  | {
      readonly kind: 'kept';
      /** How many bytes of the chunk were kept; the offset of the upload moved by them. */
      readonly sizeBytes: number;
      readonly digest: string;
      /** Bytes came past the declared length of the upload; they were not kept. */
      readonly isPastLength: boolean;
      /** Why the bytes stopped before their end; the bytes before it are kept. */
      readonly failure?: unknown;
      /** Whether the store may hold a whole part now, to be cut as after any chunk. */
      readonly shouldCut: boolean;
    };

/** The chunk being written: what is kept of it so far, and where. */
interface Progress {
  readonly uploader: ChunkedUploader;
  readonly record: ChunkedUploadRecord;
  readonly multipart: ChunkedUploadMultipart;
  readonly chunk: DirectChunk;
  readonly source: ChunkSource;
  /** The offset of the upload in the store. */
  offsetBytes: number;
  /** The SHA-256 of the bytes of the chunk kept so far. */
  hash: ChunkDigest;
}

/** The part to fill next: its buffer holds the bytes of the store before the chunk. */
interface OpenPart {
  readonly partNumber: number;
  /** Where the part starts in the file. */
  readonly startBytes: number;
  readonly buffer: Uint8Array;
  /** The bytes at its start that the store holds already. */
  readonly tailBytes: number;
}

/**
 * The parts a chunk fills, written to the target bucket without the chunk store in between
 * (file-236): the bytes gather in the part buffer of the upload, each full part goes to `putPart`,
 * and the store moves the offset over it together with the part (`appendPart`), so it never counts
 * a byte that is neither in the bucket nor in the store. What is left under a part goes to the
 * store, and so does everything a part write that failed, a cut or a slow client left in memory.
 */
class DirectParts {
  /**
   * Whether a chunk can fill a part or ends the file; `false` for a chunk that only adds to the
   * bytes under a part, for one of unknown size and for an upload without native parts.
   */
  fits(record: ChunkedUploadRecord, startBytes: number, sizeBytes: number): boolean {
    const partBytes = record.multipart?.partBytes;
    const endBytes = startBytes + sizeBytes;
    return (
      partBytes !== undefined &&
      sizeBytes > 0 &&
      (endBytes === record.lengthBytes ||
        (endBytes < record.lengthBytes && (startBytes % partBytes) + sizeBytes >= partBytes))
    );
  }

  /**
   * Writes a chunk that `fits`. `undefined`, with nothing of it read, when the store holds a whole
   * part already (a part write failed before) or its bytes cannot be read back: the chunk goes to
   * the store then, and the parts are cut from it.
   */
  async write(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    chunk: DirectChunk,
  ): Promise<DirectWritten | undefined> {
    const { multipart } = record;
    const first =
      multipart === undefined ? undefined : await this._firstPart(uploader, record, multipart);
    if (multipart === undefined || first === undefined) {
      return undefined;
    }
    const source = new ChunkSource(chunk.stream);
    const offsetBytes = chunk.startBytes;
    try {
      return await this._write(
        { uploader, record, multipart, chunk, source, offsetBytes, hash: source.hash },
        first,
      );
    } finally {
      void source.release();
    }
  }

  private async _write(progress: Progress, first: OpenPart): Promise<DirectWritten> {
    const { uploader, record, multipart, chunk, source } = progress;
    const endBytes = chunk.startBytes + chunk.sizeBytes;
    let part = first;
    for (;;) {
      const { buffer, tailBytes } = part;
      const filled = await this._fill(uploader, source, buffer, tailBytes);
      if (filled < buffer.length) {
        // The chunk was cut, or its client is slow: the store takes it from here.
        return this._store(progress, buffer.subarray(tailBytes, filled), true);
      }
      const written = await this._put(progress, part);
      if (written === undefined) {
        // The bucket did not take the part: the next chunk or the completion writes it again.
        return this._store(progress, buffer.subarray(tailBytes), false);
      }
      const partEndBytes = part.startBytes + buffer.length;
      const hash = source.hash;
      const isKept =
        written !== 'lost' &&
        (await uploader.store.appendPart(record.id, {
          startBytes: progress.offsetBytes,
          chunkStartBytes: chunk.startBytes,
          part: { ...written, endBytes: partEndBytes },
          digest: hash.copy().digest('hex'),
          expiresAtMs: chunk.expiresAtMs,
        }));
      if (!isKept) {
        return this._lost(progress);
      }
      partCutter.keepBuffer(uploader, record.id, buffer, multipart.partBytes);
      progress.offsetBytes = partEndBytes;
      progress.hash = hash;
      if (partEndBytes === endBytes && (await source.isEnded())) {
        return {
          kind: 'kept',
          sizeBytes: chunk.sizeBytes,
          digest: hash.digest('hex'),
          isPastLength: false,
          shouldCut: false,
        };
      }
      const size = Math.min(multipart.partBytes, record.lengthBytes - partEndBytes);
      if (size === 0 || endBytes - partEndBytes < size) {
        return this._store(progress, new Uint8Array(0), false);
      }
      part = {
        partNumber: part.partNumber + 1,
        startBytes: partEndBytes,
        buffer: this._bufferOf(uploader, record.id, size, multipart.partBytes),
        tailBytes: 0,
      };
    }
  }

  /** The part the chunk goes on with, the bytes the store holds of it read back into its buffer. */
  private async _firstPart(
    uploader: ChunkedUploader,
    record: ChunkedUploadRecord,
    multipart: ChunkedUploadMultipart,
  ): Promise<OpenPart | undefined> {
    const { partBytes } = multipart;
    const deadline = new StallDeadline(this._putMsOf(uploader, partBytes));
    try {
      const parts = await deadline.bound(uploader.store.parts(record.id));
      const startBytes = parts.reduce((sum, p) => sum + p.sizeBytes, 0);
      const tailBytes = record.offsetBytes - startBytes;
      if (tailBytes < 0 || tailBytes >= partBytes) {
        return undefined;
      }
      const size = Math.min(partBytes, record.lengthBytes - startBytes);
      const buffer = this._bufferOf(uploader, record.id, size, partBytes);
      if (tailBytes > 0) {
        const range = { fromBytes: startBytes, into: buffer.subarray(0, tailBytes) };
        await deadline.bound(partCutter.read(uploader, record.id, range, deadline.signal));
      }
      return { partNumber: parts.length + 1, startBytes, buffer, tailBytes };
    } catch (e) {
      log.warn('the start of a part could not be read back; its chunk goes to the store', {
        uploader: uploader.name,
        error: e,
      });
      return undefined;
    } finally {
      deadline.stop();
    }
  }

  /**
   * Fills a part from the chunk. Where the store writes bytes as they arrive, only as long as
   * `GATHER_MS`; a store that takes a chunk whole would hold more of it in memory.
   */
  private async _fill(
    uploader: ChunkedUploader,
    source: ChunkSource,
    buffer: Uint8Array,
    at: number,
  ): Promise<number> {
    if (uploader.store.appendStream === undefined) {
      return source.fill(buffer, at);
    }
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => {
      late.resolve(undefined);
    }, GATHER_MS);
    try {
      return await source.fill(buffer, at, late.promise);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Writes a full part to the bucket. `lost` when the upload moved on meanwhile (nothing is
   * written over the part another call kept), `undefined` when the write failed or took too long.
   */
  private async _put(progress: Progress, part: OpenPart): Promise<BucketPart | 'lost' | undefined> {
    const { uploader, record, multipart } = progress;
    const deadline = new StallDeadline(this._putMsOf(uploader, part.buffer.length));
    try {
      const now = await deadline.bound(uploader.store.find(record.id));
      if (now?.state !== 'uploading' || now.offsetBytes !== progress.offsetBytes) {
        return 'lost';
      }
      return await partCutter.writePart(
        uploader,
        { id: record.id, multipart, partNumber: part.partNumber, bytes: part.buffer },
        deadline,
      );
    } catch (e) {
      log.warn('a part of a chunked upload could not be written; its bytes go to the store', {
        uploader: uploader.name,
        error: e,
      });
      return undefined;
    } finally {
      deadline.stop();
    }
  }

  /** Hands the rest of the chunk to the store: `first` (taken, not kept yet), then what arrives. */
  private async _store(
    progress: Progress,
    first: Uint8Array,
    shouldCut: boolean,
  ): Promise<DirectWritten> {
    const { uploader, record, chunk, source, hash, offsetBytes } = progress;
    const { store } = uploader;
    const { startBytes, expiresAtMs } = chunk;
    const before = offsetBytes - startBytes;
    if (store.appendStream !== undefined) {
      const written = await store.appendStream(record.id, {
        startBytes: offsetBytes,
        bytes: source.rest(first),
        expiresAtMs,
        chunk: { startBytes, hash },
      });
      return written === undefined
        ? this._lost(progress)
        : { kind: 'kept', ...written, sizeBytes: before + written.sizeBytes, shouldCut };
    }
    const pieces: Uint8Array[] = [];
    let failure: { readonly failure: unknown } | undefined;
    try {
      for await (const piece of source.rest(first)) {
        pieces.push(piece);
      }
    } catch (e) {
      // The bytes before it are kept, as after any cut.
      failure = { failure: e };
    }
    const all = pieces.length === 1 && pieces[0] !== undefined ? pieces[0] : Buffer.concat(pieces);
    const bytes = all.subarray(0, record.lengthBytes - offsetBytes);
    const sizeBytes = before + bytes.length;
    const digest = hash.update(bytes).digest('hex');
    if (
      bytes.length > 0 &&
      !(await store.append(record.id, {
        startBytes: offsetBytes,
        chunkStartBytes: startBytes,
        bytes,
        digest,
        expiresAtMs,
      }))
    ) {
      await this._giveUp(progress);
      return { kind: 'lost', sizeBytes, digest };
    }
    const isPastLength = bytes.length < all.length;
    return { kind: 'kept', sizeBytes, digest, isPastLength, ...failure, shouldCut };
  }

  /** Another call won: the chunk is read to its end, to tell a repeat from another chunk. */
  private async _lost(progress: Progress): Promise<DirectWritten> {
    const { source } = progress;
    await this._giveUp(progress);
    await source.drain();
    return { kind: 'lost', sizeBytes: source.sizeBytes, digest: source.hash.digest('hex') };
  }

  /**
   * An upload removed while its part was being written gave its multipart upload up before the part
   * landed, and a storage may keep such a part (S3): given up again.
   */
  private async _giveUp({ uploader, record }: Progress): Promise<void> {
    if ((await uploader.store.find(record.id)) === undefined) {
      await partCutter.discard(uploader, record);
    }
  }

  /** The part buffer of the upload; a view of it for the last, shorter part. */
  private _bufferOf(
    uploader: ChunkedUploader,
    id: string,
    size: number,
    partBytes: number,
  ): Uint8Array {
    const buffer = partCutter.takeBuffer(uploader, id, { size, partBytes });
    return buffer.length === size ? buffer : buffer.subarray(0, size);
  }

  private _putMsOf(uploader: ChunkedUploader, bytes: number): number {
    return Math.min(
      uploader.settings.completionLeaseMs,
      PUT_MS * Math.max(1, Math.ceil(bytes / PUT_BYTES)),
    );
  }
}

/** The parts of a chunk written straight to the bucket. */
export const directParts = new DirectParts();
