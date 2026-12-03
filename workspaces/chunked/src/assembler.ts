import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { BaseError, logger } from '@leyyo/core';
import type { FileLookup } from '@leyyo/file';
import { fileProber } from '@leyyo/file-probe';
import type { FileProbe } from '@leyyo/file-upload';
import type { ChunkedFileForm } from './chunked-file-form.ts';
import type { ChunkedFile, ChunkedUploadInfo } from './chunked-file.ts';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { partCutter } from './part-cutter.ts';
import type { ChunkedUploadRecord } from './store.ts';

const log = logger.named('leyyo.file.chunked.ChunkAssembler');

/** The media type of a file whose type was not declared. */
const UNKNOWN_TYPE = 'application/octet-stream';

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
  content?: Uint8Array | (() => Promise<Uint8Array> | AsyncIterable<Uint8Array>);
  location?: string;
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
      const object = await partCutter.assemble(target.uploader, record, multipart, headBytes);
      return { ...object, key: multipart.key, isNative: true };
    }
    const head = new HeadKeeper(headBytes);
    const chunks = target.uploader.store.chunks(record.id);
    if (target.form === 'buffer') {
      const parts: Uint8Array[] = [];
      for await (const chunk of chunks) {
        head.add(chunk);
        parts.push(chunk);
      }
      const bytes = new Uint8Array(Buffer.concat(parts));
      return { head: head.bytes, sizeBytes: bytes.length, bytes };
    }
    if (target.form === 'path') {
      return this._toFile(target, head, chunks);
    }
    return this._toBucket(target, record, head, chunks);
  }

  /** The key of the object of an upload in the target bucket: the route's `keyOf`, else its id. */
  keyOf(target: AssemblyTarget, upload: ChunkedUploadInfo): string {
    return target.keyOf === undefined ? upload.id : target.keyOf(upload);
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

  /** The whole content and a location for ffprobe, by the form of the file. */
  sourceOf(target: AssemblyTarget, written: Written): ContentSource {
    if (written.bytes !== undefined) {
      return { content: written.bytes };
    }
    if (written.path !== undefined) {
      const path = written.path;
      return { content: () => fileChunks(path), location: path };
    }
    const key = written.key ?? '';
    const bucket = target.uploader.target;
    return { content: () => bucket.read(key) };
  }

  /** The whole content as a stream, for `save` of a file hook. */
  contentOf(target: AssemblyTarget, written: Written): AsyncIterable<Uint8Array> {
    if (written.path !== undefined) {
      return fileChunks(written.path);
    }
    const bytes = written.bytes;
    const key = written.key ?? '';
    const read = (): Promise<Uint8Array> =>
      bytes === undefined ? target.uploader.target.read(key) : Promise.resolve(bytes);
    return (async function* whole(): AsyncGenerator<Uint8Array> {
      yield await read();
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
    return { ...base, path, moveTo: (destination) => this._move(path, destination) };
  }

  /**
   * After the handler: a temp file goes unless it was moved; the object of a failed completion
   * goes from the bucket too.
   */
  async cleanUp(target: AssemblyTarget, written: Written, isDone: boolean): Promise<void> {
    try {
      if (written.path !== undefined) {
        await rm(written.path, { force: true });
      }
      if (!isDone && written.key !== undefined && written.isNative !== true) {
        await target.uploader.target.delete(written.key);
      }
    } catch (e) {
      log.warn('a file of a chunked upload could not be removed', {
        uploader: target.uploader.name,
        error: e,
      });
    }
  }

  /** Moves a temp file: a rename, or a copy across devices. */
  private async _move(path: string, destination: string): Promise<void> {
    try {
      await rename(path, destination);
    } catch (e) {
      if ((e as { code?: unknown }).code !== 'EXDEV') {
        throw BaseError.from(e, 'The temp file of a chunked upload could not be moved');
      }
      await copyFile(path, destination);
      await rm(path, { force: true });
    }
  }

  /** Writes the chunks into a new temp file of mode 0600 with a random name. */
  private async _toFile(
    target: AssemblyTarget,
    head: HeadKeeper,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<Written> {
    const dir = target.uploader.settings.tempDir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${randomBytes(18).toString('base64url')}.part`);
    const out = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    let sizeBytes = 0;
    try {
      for await (const chunk of chunks) {
        head.add(chunk);
        sizeBytes += chunk.length;
        if (!out.write(chunk) && !(await this._drained(out, target))) {
          // The file closed early: `finished` below gives its error.
          break;
        }
      }
      out.end();
      await finished(out);
    } catch (e) {
      out.destroy();
      await rm(path, { force: true });
      throw BaseError.cast(e);
    }
    return { head: head.bytes, sizeBytes, path };
  }

  /**
   * Waits until what was written was taken (`drain`: the bucket's put read it, the temp file wrote
   * it), or the stream closed because its reader or the file failed: `false` then; an `error` of
   * the stream is thrown. Bounded by the completion lease of the uploader, after which another
   * call may take the completion over: a put that neither reads nor fails never holds the call.
   * @throws {AbortError} past the bound.
   */
  private async _drained(body: Writable, target: AssemblyTarget): Promise<boolean> {
    if (body.destroyed) {
      return false;
    }
    const stop = new AbortController();
    const timer = setTimeout(() => {
      stop.abort();
    }, target.uploader.settings.completionLeaseMs);
    try {
      const [event] = await Promise.race([
        once(body, 'drain', { signal: stop.signal }).then(() => ['drain']),
        once(body, 'close', { signal: stop.signal }).then(() => ['close']),
      ]);
      return event === 'drain';
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }

  /**
   * Waits for a failed put to settle, bounded by the completion lease: a put that neither reads its
   * body nor fails when the body is destroyed never holds the call.
   */
  private async _settled(putting: Promise<unknown>, target: AssemblyTarget): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, target.uploader.settings.completionLeaseMs);
      timer.unref();
    });
    try {
      await Promise.race([
        putting.then(
          () => undefined,
          () => undefined,
        ),
        bound,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads chunks until the head is full or they end: the chunks read, and the next result of the
   * iterator, not yet kept.
   */
  private async _readHead(
    iterator: AsyncIterator<Uint8Array>,
    head: HeadKeeper,
  ): Promise<{ readonly early: Uint8Array[]; readonly next: IteratorResult<Uint8Array> }> {
    const early: Uint8Array[] = [];
    let next = await iterator.next();
    while (next.done !== true && !head.isFull) {
      head.add(next.value);
      early.push(next.value);
      next = await iterator.next();
    }
    return { early, next };
  }

  /**
   * Streams the chunks into the target bucket under the key of the route, with the type the
   * content shows: the first `headBytes` are read before the put starts, so the object is stored
   * with `fileProber.storedType` of the declared type and the type of its magic bytes, never with
   * the declaration alone.
   * @throws {FileTypeMismatchError} 422 when the content contradicts the declared type; nothing
   * is put then.
   */
  private async _toBucket(
    target: AssemblyTarget,
    record: ChunkedUploadRecord,
    head: HeadKeeper,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<Written> {
    const bucket = target.uploader.target;
    const key = this.keyOf(target, {
      id: record.id,
      metadata: record.metadata,
      owner: record.owner,
    });
    const iterator = chunks[Symbol.asyncIterator]();
    const { early, next } = await this._readHead(iterator, head);
    let contentType: string;
    try {
      contentType = fileProber.storedType(
        this.declaredTypeOf(record.metadata),
        await fileProber.mediaType(head.bytes),
      );
    } catch (e) {
      await iterator.return?.();
      throw e;
    }
    const all = async function* rest(): AsyncGenerator<Uint8Array> {
      yield* early;
      for (let item = next; item.done !== true; item = await iterator.next()) {
        yield item.value;
      }
    };
    const body = new PassThrough();
    const putting = bucket.put(key, body, { contentType });
    // A failed put ends the loop below at its next write.
    putting.catch(() => {
      body.destroy();
    });
    let sizeBytes = 0;
    try {
      // The head is full or the chunks ended: what follows needs no keeping.
      for await (const chunk of all()) {
        sizeBytes += chunk.length;
        if (!body.write(chunk) && !(await this._drained(body, target))) {
          // The put stopped reading (it failed, or never started): its error is the answer.
          break;
        }
      }
      body.end();
      await putting;
    } catch (e) {
      body.destroy();
      await iterator.return?.();
      await this._settled(putting, target);
      await bucket.delete(key).catch(() => undefined);
      throw BaseError.cast(e);
    }
    return { head: head.bytes, sizeBytes, key };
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

/**
 * The bytes of a file, as a stream of chunks.
 * @yields {Uint8Array} The chunks of the file.
 */
async function* fileChunks(path: string): AsyncIterable<Uint8Array> {
  for await (const chunk of createReadStream(path)) {
    yield chunk as Uint8Array;
  }
}

/** Puts the chunks of an upload together. */
export const chunkAssembler = new ChunkAssembler();
