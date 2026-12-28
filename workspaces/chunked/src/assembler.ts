import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { BaseError, logger } from '@leyyo/core';
import type { BucketBase } from '@leyyo/bucket';
import type { FileLookup } from '@leyyo/file';
import { fileProber } from '@leyyo/file-probe';
import type { FileProbe } from '@leyyo/file-upload';
import { uploadFiles } from '@leyyo/server';
import { CHUNKED_BUFFER_MAX_BYTES, type ChunkedFileForm } from './chunked-file-form.ts';
import { ChunkedUploadCorruptError } from './errors/chunked-upload-corrupt.error.ts';
import { ChunkedUploadTooLargeError } from './errors/chunked-upload-too-large.error.ts';
import type { ChunkedFile, ChunkedUploadInfo } from './chunked-file.ts';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { claimKeeper } from './claim-keeper.ts';
import { partCutter } from './part-cutter.ts';
import { StallDeadline } from './stall-deadline.ts';
import { stagedKey } from './staged-key.ts';
import type { ChunkedUploadRecord } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('ChunkAssembler'));

/** The media type of a file whose type was not declared. */
const UNKNOWN_TYPE = 'application/octet-stream';
/** The largest object S3 copies in one request; a larger one is streamed through the pod. */
const COPY_MAX_BYTES = 5 * 1024 ** 3;
/** How long the link ffprobe reads an object of the bucket through stays valid. */
const PROBE_LINK_SECONDS = 600;

/** Where an upload is put together: its uploader, the form of its route and its key. */
export interface AssemblyTarget {
  readonly uploader: ChunkedUploader;
  readonly form: ChunkedFileForm;
  readonly keyOf?: ((upload: ChunkedUploadInfo) => string) | undefined;
}

/** What was written when the chunks were put together, to hand over or to remove. */
export interface Written {
  /** The first bytes, for the probe. */
  readonly head: Uint8Array;
  readonly sizeBytes: number;
  readonly key?: string;
  /** The staged object, while it is there: its file goes, or went, to a key others may share. */
  readonly stagedKey?: string;
  readonly bytes?: Uint8Array;
  readonly path?: string;
  /**
   * The object was put together from native parts: a failed completion keeps it for its repeat,
   * the removal of the upload deletes it.
   */
  readonly isNative?: boolean;
}

/** What the content rules read: the whole content and a location for ffprobe. */
interface ContentSource {
  content: Uint8Array | (() => Promise<Uint8Array> | AsyncIterable<Uint8Array>);
  location: string | (() => Promise<string>);
  /** Removes the temp file `location` wrote, if it did. */
  release(): Promise<void>;
}

/**
 * Puts the chunks of an upload together in the form of its route, one chunk in memory at a time
 * (but `buffer`): streamed into the target bucket (whose driver uploads in parts of its own), into
 * a temp file of mode 0600, or into one buffer.
 */
class ChunkAssembler {
  /** Puts the chunks together, keeping the first `headBytes` for the probe. */
  async assemble(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    headBytes: number,
  ): Promise<Written> {
    const multipart = record.multipart;
    if (multipart !== undefined && target.form === 'bucket') {
      const deadline = this._deadline(target, record);
      try {
        const object = await deadline.bound(
          partCutter.assemble(target.uploader, record, multipart, { headBytes, deadline }),
        );
        return {
          ...object,
          key: multipart.key,
          isNative: true,
          ...(stagedKey.isStaged(multipart.key) ? { stagedKey: multipart.key } : {}),
        };
      } catch (error) {
        deadline.cancel(error);
        throw BaseError.cast(error);
      } finally {
        deadline.stop();
      }
    }
    const chunks = target.uploader.store.chunks(record.id);
    if (target.form === 'buffer') {
      return this._toBuffer(target, record, chunks, headBytes);
    }
    const head = new HeadKeeper(headBytes);
    if (target.form === 'path') {
      return this._toFile(target, record, head, chunks);
    }
    return this._toBucket(target, record, head, chunks);
  }

  /** The key of the object of an upload in the target bucket: the route's `keyOf`, else its id. */
  keyOf(target: AssemblyTarget, upload: ChunkedUploadInfo): string {
    return target.keyOf === undefined ? upload.id : target.keyOf(upload);
  }

  /**
   * Copies a staged object to the key of the route, once its content passed the rules; the staged
   * one stays until `cleanUp`. Anything else is given back as it is.
   */
  async publish(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    written: Written,
    contentType: string,
  ): Promise<Written> {
    const from = written.stagedKey;
    if (from === undefined) {
      return written;
    }
    const bucket = target.uploader.target;
    const { id, metadata, owner } = record;
    const key = this.keyOf(target, { id, metadata, owner });
    if (written.sizeBytes > COPY_MAX_BYTES) {
      await bucket.put(key, (await bucket.get(from)).body, { contentType });
    } else {
      await bucket.copy(from, key);
    }
    return { ...written, key };
  }

  /** The media type the client declared: `filetype` of the metadata, else `type`. */
  declaredTypeOf(metadata: Readonly<Record<string, string>>): string | undefined {
    return metadata['filetype'] ?? metadata['type'];
  }

  /**
   * The media type a multipart upload starts with, before any byte is there: the declared one.
   * The completion checks it against the content (`fileProber.storedType`) and refuses a mismatch.
   */
  contentTypeOf(metadata: Readonly<Record<string, string>>): string {
    return this.declaredTypeOf(metadata) ?? UNKNOWN_TYPE;
  }

  /**
   * The whole content and a location for ffprobe, by the form of the file: the temp file of
   * `path`, a short-lived link of the bucket; a file in memory and an object of a bucket without
   * links are written to a temp file when ffprobe asks, which `release` removes.
   */
  sourceOf(target: AssemblyTarget, written: Written): ContentSource {
    const { bytes, path } = written;
    if (path !== undefined) {
      return {
        content: () => this._fileChunks(path),
        location: path,
        release: () => Promise.resolve(),
      };
    }
    const key = written.key ?? '';
    const bucket = target.uploader.target;
    const temp = uploadFiles.newPath(target.uploader.settings.tempDir);
    const release = async (): Promise<void> => {
      try {
        await rm(temp, { force: true });
      } catch (e) {
        // The sweep of the next start removes it.
        log.warn('a temp file of a probe could not be removed', { error: e });
      }
    };
    if (bytes !== undefined) {
      return {
        content: bytes,
        location: () => this._toTemp(temp, Readable.from([bytes])),
        release,
      };
    }
    const content = (): AsyncIterable<Uint8Array> => this._bucketChunks(bucket, key);
    return {
      content,
      location: () =>
        bucket.hasLinks
          ? bucket.signUrl(key, { expiresInSeconds: PROBE_LINK_SECONDS })
          : this._toTemp(temp, Readable.from(content(), { objectMode: false })),
      release,
    };
  }

  /** The whole content as a stream, for `save` of a file hook. */
  contentOf(target: AssemblyTarget, written: Written): AsyncIterable<Uint8Array> {
    if (written.path !== undefined) {
      return this._fileChunks(written.path);
    }
    const bytes = written.bytes;
    if (bytes === undefined) {
      return this._bucketChunks(target.uploader.target, written.key ?? '');
    }
    return (async function* whole(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(bytes);
    })();
  }

  /** The file the handler gets. */
  fileOf(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    written: Written,
    probed: { readonly probe: FileProbe; readonly checked: unknown; readonly lookup?: FileLookup },
  ): ChunkedFile {
    const base = {
      uploadId: record.id,
      form: target.form,
      name: record.metadata['filename'] ?? record.metadata['name'],
      mediaType: probed.probe.mediaType,
      sizeBytes: written.sizeBytes,
      probe: probed.probe,
      checked: probed.checked,
      metadata: record.metadata,
      owner: record.owner,
      ...(probed.lookup === undefined ? {} : { lookup: probed.lookup }),
    };
    if (written.key !== undefined) {
      return { ...base, key: written.key, bucket: target.uploader.target.name };
    }
    if (written.bytes !== undefined) {
      return { ...base, bytes: written.bytes };
    }
    const path = written.path ?? '';
    return { ...base, path, moveTo: (destination) => uploadFiles.move(path, destination) };
  }

  /**
   * After the handler: a temp file goes unless it was moved; the object of a failed completion
   * goes from the bucket too, unless its key is shared: another upload may have written it. A
   * staged object goes; one of native parts stays for the repeat of a failed completion
   * (`dropStaged` after a finished one).
   */
  async cleanUp(target: AssemblyTarget, written: Written, isDone: boolean): Promise<void> {
    try {
      if (written.path !== undefined) {
        await rm(written.path, { force: true });
      }
      const bucket = target.uploader.target;
      if (written.stagedKey !== undefined) {
        if (written.isNative !== true) {
          await bucket.delete(written.stagedKey);
        }
      } else if (!isDone && written.key !== undefined && written.isNative !== true) {
        await bucket.delete(written.key);
      }
    } catch (e) {
      log.warn('a file of a chunked upload could not be removed', {
        uploader: target.uploader.name,
        error: e,
      });
    }
  }

  /** After a finished completion: the staged object of native parts goes. */
  async dropStaged(target: AssemblyTarget, written: Written): Promise<void> {
    if (written.stagedKey !== undefined && written.isNative === true) {
      await this.cleanUp(target, { ...written, isNative: false }, true);
    }
  }

  /** Writes a stream to a new temp file of mode 0600; its path. */
  private async _toTemp(path: string, from: Readable): Promise<string> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await pipeline(from, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    return path;
  }

  /** Fills one destination buffer without retaining or concatenating the uploaded chunks. */
  private async _toBuffer(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    chunks: AsyncIterable<Uint8Array>,
    headBytes: number,
  ): Promise<Written> {
    const { lengthBytes } = record;
    if (!Number.isSafeInteger(lengthBytes) || lengthBytes < 0) {
      throw new ChunkedUploadCorruptError({ lengthBytes });
    }
    if (lengthBytes > CHUNKED_BUFFER_MAX_BYTES) {
      throw new ChunkedUploadTooLargeError({ maxSizeBytes: CHUNKED_BUFFER_MAX_BYTES });
    }
    const bytes = new Uint8Array(lengthBytes);
    const iterator = chunks[Symbol.asyncIterator]();
    const deadline = this._deadline(target, record);
    let offset = 0;
    try {
      for (;;) {
        const part = await deadline.bound(iterator.next());
        if (part.done === true) {
          break;
        }
        if (part.value.length > lengthBytes - offset) {
          throw new ChunkedUploadCorruptError({ lengthBytes });
        }
        bytes.set(part.value, offset);
        offset += part.value.length;
        deadline.renew();
      }
      if (offset !== lengthBytes) {
        throw new ChunkedUploadCorruptError({ lengthBytes });
      }
      return { bytes, sizeBytes: offset, head: bytes.subarray(0, headBytes) };
    } catch (error) {
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
      throw BaseError.cast(error);
    } finally {
      deadline.stop();
    }
  }

  /**
   * Writes the chunks into a new temp file of mode 0600, named as the server names the temp files
   * of uploads (`uploadFiles.newPath`: the process id and a random part), so the sweep of a
   * restarted pod removes those of a process that crashed (file-2).
   * @throws {ChunkedUploadCorruptError} 409 when the chunks do not add up to the length; the file
   * is removed.
   */
  private async _toFile(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    head: HeadKeeper,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<Written> {
    const { lengthBytes } = record;
    const dir = target.uploader.settings.tempDir;
    const path = uploadFiles.newPath(dir);
    const deadline = this._deadline(target, record);
    let sizeBytes = 0;
    try {
      await deadline.bound(mkdir(dir, { recursive: true, mode: 0o700 }));
      const out = createWriteStream(path, { flags: 'wx', mode: 0o600 });
      let ownsPath = false;
      out.once('open', () => {
        ownsPath = true;
      });
      const closed = new Promise<void>((resolve) => {
        out.once('close', resolve);
      });
      const written = finished(out, { cleanup: true });
      const source = async function* content(): AsyncGenerator<Uint8Array> {
        for await (const chunk of chunks) {
          deadline.signal.throwIfAborted();
          if (chunk.length > lengthBytes - sizeBytes) {
            throw new ChunkedUploadCorruptError({ lengthBytes });
          }
          head.add(chunk);
          sizeBytes += chunk.length;
          deadline.renew();
          yield chunk;
        }
      };
      try {
        const pumping = pipeline(Readable.from(source(), { objectMode: false }), out, {
          signal: deadline.signal,
        });
        // The destination may fail while an input iterator refuses to return.
        await deadline.bound(Promise.all([written, pumping]));
        if (sizeBytes !== lengthBytes) {
          throw new ChunkedUploadCorruptError({ lengthBytes });
        }
      } catch (error) {
        deadline.cancel(error);
        out.destroy();
        // Wait for a pending open to close before unlinking, including when it completes late.
        const cleanup = closed
          .then(async () => {
            if (ownsPath) {
              await rm(path, { force: true });
            }
          })
          .catch((failure: unknown) => {
            log.warn('a temporary upload file could not be removed', failure);
          });
        // After a stall the removal goes on behind the answer; else it is waited for, bounded by
        // a stall of its own (the deadline above is canceled).
        if (!deadline.isStall(error)) {
          await this._removeWithin(target, cleanup);
        }
        throw error;
      }
      return { head: head.bytes, sizeBytes, path };
    } catch (error) {
      throw BaseError.cast(error);
    } finally {
      deadline.stop();
    }
  }

  /**
   * The deadline of each stall of an assembly: the completion lease of the uploader, renewed by
   * every chunk read or taken, so only a stall (never a slow, progressing upload) runs out. With
   * the record of a claimed upload the progress renews its completion claim too.
   */
  private _deadline(target: AssemblyTarget, record?: ChunkedUploadRecord): StallDeadline {
    const { uploader } = target;
    return new StallDeadline(
      uploader.settings.completionLeaseMs,
      record === undefined
        ? undefined
        : claimKeeper.renewalOf(uploader, record.id, record.completionClaim),
    );
  }

  /**
   * Waits for the removal of what a failed assembly wrote, bounded by a stall of its own (the
   * assembly's deadline is canceled then); its failure is dropped.
   */
  private async _removeWithin(target: AssemblyTarget, removing: Promise<unknown>): Promise<void> {
    const removal = this._deadline(target);
    await removal.bound(removing).catch(() => undefined);
    removal.stop();
  }

  /** Reads the probe head without starting another read once it is full. */
  private async _readHead(
    iterator: AsyncIterator<Uint8Array>,
    head: HeadKeeper,
    deadline: StallDeadline,
  ): Promise<{ chunks: readonly Uint8Array[]; done: boolean }> {
    const early: Uint8Array[] = [];
    while (!head.isFull) {
      deadline.signal.throwIfAborted();
      const next = await iterator.next();
      if (next.done === true) {
        return { chunks: early, done: true };
      }
      head.add(next.value);
      early.push(next.value);
      deadline.renew();
    }
    return { chunks: early, done: false };
  }

  /**
   * Streams the chunks into the target bucket under the key of the route, with the type the
   * content shows: the first `headBytes` are read before the put starts, so the object is stored
   * with `fileProber.storedType` of the declared type and the type of its magic bytes, never with
   * the declaration alone.
   * @throws {FileTypeMismatchError} 422 when the content contradicts the declared type; nothing
   * is put then. {ChunkedUploadCorruptError} 409 when the chunks do not add up to the length; the
   * object is deleted.
   */
  private async _toBucket(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    head: HeadKeeper,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<Written> {
    const bucket = target.uploader.target;
    const { id, metadata, owner } = record;
    const finalKey = this.keyOf(target, { id, metadata, owner });
    const isStaged = stagedKey.isShared(id, finalKey);
    const key = isStaged ? stagedKey.create(id) : finalKey;
    const { lengthBytes } = record;
    const iterator = chunks[Symbol.asyncIterator]();
    const deadline = this._deadline(target, record);
    const { signal } = deadline;
    let body: Readable | undefined;
    let sizeBytes = 0;
    try {
      const early = await deadline.bound(this._readHead(iterator, head, deadline));
      const detected = await deadline.bound(fileProber.mediaType(head.bytes));
      const contentType = fileProber.storedType(this.declaredTypeOf(record.metadata), detected);
      const count = (chunk: Uint8Array): void => {
        if (chunk.length > lengthBytes - sizeBytes) {
          throw new ChunkedUploadCorruptError({ lengthBytes });
        }
        sizeBytes += chunk.length;
      };
      const source = async function* content(): AsyncGenerator<Uint8Array> {
        for (const chunk of early.chunks) {
          count(chunk);
          deadline.renew();
          yield chunk;
        }
        if (early.done) {
          return;
        }
        signal.throwIfAborted();
        let item = await iterator.next();
        while (item.done !== true) {
          signal.throwIfAborted();
          count(item.value);
          deadline.renew();
          yield item.value;
          item = await iterator.next();
        }
      };
      body = Readable.from(source(), { objectMode: false });
      const consumed = finished(body, { cleanup: true });
      const input = body;
      const putting = Promise.resolve().then(() => bucket.put(key, input, { contentType, signal }));
      await deadline.bound(Promise.all([consumed, putting]));
      if (sizeBytes !== lengthBytes) {
        throw new ChunkedUploadCorruptError({ lengthBytes });
      }
      return { head: head.bytes, sizeBytes, key, ...(isStaged ? { stagedKey: key } : {}) };
    } catch (failure) {
      deadline.cancel(failure);
      body?.destroy();
      // A store may leave next() pending, in which case return() can wait as well.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
      if (body !== undefined && !deadline.isStall(failure)) {
        await this._removeWithin(target, this._deleteFailedPut(target, record, key));
      }
      throw BaseError.cast(failure);
    } finally {
      deadline.stop();
    }
  }

  /**
   * The bytes of a file, as a stream of chunks.
   * @yields {Uint8Array} The chunks of the file.
   */
  private async *_fileChunks(path: string): AsyncIterable<Uint8Array> {
    for await (const chunk of createReadStream(path)) {
      yield chunk as Uint8Array;
    }
  }

  /**
   * Opens a bucket object on demand; early iteration exit cancels its body.
   * @yields {Uint8Array} The chunks of the object.
   */
  private async *_bucketChunks(bucket: BucketBase, key: string): AsyncIterable<Uint8Array> {
    for await (const chunk of (await bucket.get(key)).body) {
      yield chunk;
    }
  }

  /** A timed-out put can still complete on the server. Its shared destination is left alone. */
  private async _deleteFailedPut(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    key: string,
  ): Promise<void> {
    const claim = record.completionClaim;
    if (
      claim === undefined ||
      (await target.uploader.store.find(record.id))?.completionClaim === claim
    ) {
      await target.uploader.target.delete(key);
    }
  }
}

/** Keeps the first bytes of a stream of chunks, at most `limit`. */
class HeadKeeper {
  private readonly _parts: Uint8Array[] = [];
  private _size = 0;
  private readonly _limit: number;

  constructor(limit: number) {
    this._limit = limit;
  }

  /** Keeps what fits of a chunk. */
  add(chunk: Uint8Array): void {
    if (this._size < this._limit) {
      const part = chunk.subarray(0, this._limit - this._size);
      this._parts.push(part);
      this._size += part.length;
    }
  }

  /** Whether no more bytes are kept. */
  get isFull(): boolean {
    return this._size >= this._limit;
  }

  /** The bytes kept. */
  get bytes(): Uint8Array {
    return new Uint8Array(Buffer.concat(this._parts));
  }
}

/** Puts the chunks of an upload together. */
export const chunkAssembler = new ChunkAssembler();
