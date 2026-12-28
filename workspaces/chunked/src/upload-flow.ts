import { randomBytes } from 'node:crypto';
import { createChunkDigest } from './chunk-digest.ts';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BaseError,
  CALL_REQUEST,
  errorHeaders,
  logger,
  parseInput,
  ValidationError,
  type HandlerContext,
} from '@leyyo/core';
import type { FileLookup } from '@leyyo/file';
import type { FileProbe } from '@leyyo/file-upload';
import { FileTypeMismatchError, fileProber } from '@leyyo/file-probe';
import {
  HTTP_REQUEST,
  HTTP_RESPONSE,
  type HttpRequest,
  type HttpResponseControl,
} from '@leyyo/server';
import { answerKeeper } from './answer-keeper.ts';
import { claimKeeper } from './claim-keeper.ts';
import { chunkAssembler, type AssemblyTarget, type Written } from './assembler.ts';
import { directParts } from './direct-parts.ts';
import { partCutter } from './part-cutter.ts';
import type { ChunkedFile } from './chunked-file.ts';
import type { ChunkedFileForm } from './chunked-file-form.ts';
import type { ChunkedRoute } from './chunked-upload.ts';
import { chunkedUploaders, type ChunkedUploader } from './chunked-uploader.ts';
import { ChunkMediaTypeError } from './errors/chunk-media-type.error.ts';
import { ChunkPastLengthError } from './errors/chunk-past-length.error.ts';
import { ChunkTooLargeError } from './errors/chunk-too-large.error.ts';
import { ChunkedUploadBusyError } from './errors/chunked-upload-busy.error.ts';
import { ChunkedUploadCorruptError } from './errors/chunked-upload-corrupt.error.ts';
import { ChunkedUploadLimitError } from './errors/chunked-upload-limit.error.ts';
import { ChunkedUploadNotFoundError } from './errors/chunked-upload-not-found.error.ts';
import { ChunkedUploadTooLargeError } from './errors/chunked-upload-too-large.error.ts';
import { TusVersionUnsupportedError } from './errors/tus-version-unsupported.error.ts';
import { UploadOffsetMismatchError } from './errors/upload-offset-mismatch.error.ts';
import type {
  ChunkStore,
  ChunkStreamWritten,
  ChunkedUploadMultipart,
  ChunkedUploadRecord,
} from './store.ts';
import { CHUNK_MEDIA_TYPE, TUS_EXTENSIONS, TUS_VERSION, tusHeaders } from './tus.ts';
import { stagedKey } from './staged-key.ts';
import { uploadEvents } from './upload-events.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('UploadFlow'));

/**
 * How long `settle` waits for a chunk to start after the last one ended: a chunk cut by the stop
 * of the server reaches its route within a few milliseconds.
 */
const SETTLE_QUIET_MS = 100;

/** The methods of the creation's path, in the order of the server's `Allow`. */
const CREATION_ALLOW = 'POST, OPTIONS';

/** The methods of an upload's path (`HEAD` through the `GET` route). */
const UPLOAD_ALLOW = 'GET, HEAD, PATCH, DELETE, OPTIONS';

/** One call of a route: what every step needs. */
interface Call extends AssemblyTarget {
  readonly ctx: HandlerContext;
  readonly route: ChunkedRoute;
  readonly uploader: ChunkedUploader;
  readonly request: HttpRequest;
  readonly response: HttpResponseControl;
  /** `Class.member`, the route an upload belongs to. */
  readonly routeKey: string;
  readonly owner: string | undefined;
  readonly form: ChunkedFileForm;
  readonly handler: () => Promise<unknown>;
}

/** A chunk as it came: where it starts, its size and its SHA-256. */
interface SentChunk {
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
}

/**
 * The tus protocol over the routes of `@ChunkedUpload`: creation, the offset, chunks,
 * termination, expiry and the completion that hands the file to the handler.
 * @see https://tus.io/protocols/resumable-upload
 */
/** A chunk written as it arrives: its body and the store's streamed append. */
interface StreamedChunk {
  readonly stream: AsyncIterable<Uint8Array>;
  readonly appendStream: NonNullable<ChunkStore['appendStream']>;
}

class UploadFlow {
  /**
   * The chunk of each upload being written in this process: from the start of its `PATCH` until
   * its bytes are in the store. `HEAD` waits for it, so an offset asked right after a cut chunk
   * already counts the bytes that arrived (vs-nestjs, 2026-12-10: the old offset for about 15 ms,
   * a client resending the cut chunk got 409). Another pod's write is not seen.
   */
  private readonly _writing = new Map<string, Promise<void>>();
  /**
   * The creation running per uploader and caller in this pod: the next one of the same caller
   * waits for it, so a burst of one client counts its uploads one by one (file-175).
   */
  private readonly _creating = new Map<string, Promise<unknown>>();
  /** How many chunk writes started in this process: `settle` sees one that began meanwhile. */
  private _started = 0;

  /**
   * Waits until the chunks being written in this process are in their stores and no new one
   * started for `quietMs`: a graceful stop cuts the connections of the chunks still arriving, and
   * their routes keep the bytes that arrived (as after any cut) only if the process waits for them
   * (vs-nestjs, 2026-12-10: a SIGTERM while a chunk arrived lost it, file-233). Ends early when
   * `signal` aborts (the hook's time is up).
   */
  async settle(signal?: AbortSignal, quietMs = SETTLE_QUIET_MS): Promise<void> {
    while (signal?.aborted !== true) {
      const started = this._started;
      await Promise.all(this._writing.values());
      // A cut chunk reaches its route a moment after its connection closed: wait for it.
      await delay(quietMs, undefined, signal === undefined ? {} : { signal }).catch(
        () => undefined,
      );
      if (this._writing.size === 0 && this._started === started) {
        return;
      }
    }
  }

  /** Runs one call of a route; every answer carries `Tus-Resumable`, errors too. */
  async run(
    ctx: HandlerContext,
    route: ChunkedRoute,
    handler: () => Promise<unknown>,
  ): Promise<unknown> {
    // Checked at the start already, unless the class was loaded later (a `@Lazy()` controller).
    chunkedUploaders.$leyyo.checkOnce(route.check);
    const call = this._callOf(ctx, route, handler);
    call.response.setHeader('Tus-Resumable', TUS_VERSION);
    try {
      if (call.request.method === 'OPTIONS') {
        // The client asks what the server takes, before it knows the version: never checked.
        return this._options(call);
      }
      this._checkVersion(call.request);
      // An uploader attached while the application runs may still open (record-39).
      const opening = chunkedUploaders.$leyyo.opening(call.uploader);
      if (opening !== undefined) {
        await opening;
      }
      switch (call.request.method) {
        case 'POST':
          return await this._create(call);
        case 'PATCH':
          return await this._patch(call);
        case 'DELETE':
          return await this._terminate(call);
        case 'GET':
        case 'HEAD':
        case 'PUT':
          // GET and HEAD (the router answers HEAD with the GET route); no PUT route is made.
          return await this._head(call);
      }
      return undefined;
    } catch (e) {
      throw errorHeaders.set(BaseError.cast(e), { 'Tus-Resumable': TUS_VERSION });
    }
  }

  /** The parts of a call. */
  private _callOf(ctx: HandlerContext, route: ChunkedRoute, handler: () => Promise<unknown>): Call {
    const uploader = chunkedUploaders.get(route.uploader);
    return {
      ctx,
      route,
      uploader,
      request: ctx.get(HTTP_REQUEST),
      response: ctx.get(HTTP_RESPONSE),
      routeKey: `${ctx.host.name}.${ctx.member}`,
      owner: route.owner(ctx),
      form: route.options.as ?? (uploader.hasTarget ? 'bucket' : 'path'),
      keyOf: route.options.keyOf,
      handler,
    };
  }

  /**
   * Every request but `OPTIONS` names the version: `Tus-Resumable: 1.0.0`.
   * @throws {TusVersionUnsupportedError} 412, with `Tus-Version`.
   */
  private _checkVersion(request: HttpRequest): void {
    const version = request.headers['tus-resumable'];
    if (version !== TUS_VERSION) {
      throw errorHeaders.set(new TusVersionUnsupportedError({ version: version ?? '' }), {
        'Tus-Version': TUS_VERSION,
      });
    }
  }

  /**
   * `OPTIONS` of the creation or of an upload: 204 with what the routes take (`Tus-Version`,
   * `Tus-Extension`, `Tus-Max-Size`) and the methods of the path (`Allow`, as the server's own
   * answer gave). A CORS preflight never gets here: the server answers it before any route.
   */
  private _options(call: Call): unknown {
    const { response, route } = call;
    const isUpload = call.request.params['uploadId'] !== undefined;
    response.setStatus(204);
    response.setHeader('Tus-Version', TUS_VERSION);
    response.setHeader('Tus-Extension', TUS_EXTENSIONS);
    response.setHeader('Tus-Max-Size', String(route.maxSizeBytes));
    response.setHeader('Allow', isUpload ? UPLOAD_ALLOW : CREATION_ALLOW);
    return undefined;
  }

  /** `POST`: checks what the client declares and starts an upload; 201 with its `Location`. */
  private async _create(call: Call): Promise<unknown> {
    const { request, response, route, uploader } = call;
    const lengthBytes = tusHeaders.length(request.headers['upload-length']);
    if (lengthBytes > route.maxSizeBytes) {
      throw errorHeaders.set(new ChunkedUploadTooLargeError({ maxSizeBytes: route.maxSizeBytes }), {
        'Tus-Max-Size': String(route.maxSizeBytes),
      });
    }
    const metadata = tusHeaders.metadata(request.headers['upload-metadata']);
    this._checkDeclared(route, metadata.values, lengthBytes);
    const callerKey = call.owner ?? this._peerKey(call);
    const queueKey = `${uploader.name}\u0000${callerKey}`;
    const before = this._creating.get(queueKey);
    const created = (async () => {
      await before?.catch(() => undefined);
      return this._open(call, callerKey, lengthBytes, metadata);
    })();
    this._creating.set(queueKey, created);
    let record: ChunkedUploadRecord;
    try {
      record = await created;
    } finally {
      if (this._creating.get(queueKey) === created) {
        this._creating.delete(queueKey);
      }
    }
    await uploadEvents.emit(uploader, 'created', uploadEvents.createdOf(record));
    response.setStatus(201);
    // The creation tells what OPTIONS does too, for clients that never ask OPTIONS.
    response.setHeader('Tus-Version', TUS_VERSION);
    response.setHeader('Tus-Extension', TUS_EXTENSIONS);
    response.setHeader('Tus-Max-Size', String(route.maxSizeBytes));
    response.setHeader('Location', `${this._trimSlashes(request.path)}/${record.id}`);
    response.setHeader('Upload-Expires', tusHeaders.expires(record.expiresAtMs));
    response.setHeader('Upload-Offset', '0');
    if (lengthBytes === 0) {
      // An empty upload is complete at once; the answer stays the creation's.
      const result = await this._complete(call, record);
      response.setStatus(201);
      return result;
    }
    return undefined;
  }

  /**
   * Writes a new upload of a caller within `maxActivePerCaller`. The uploads are counted before
   * the write (no parts are begun for a caller at the limit) and again after it, since the
   * creations of other pods are not queued with this one: a write that went past the limit is
   * removed with its parts and refused. Two creations of other pods at the same moment may both be
   * refused then (the client tries again); the limit is never passed.
   * @throws {ChunkedUploadLimitError} when the caller has its limit of uploads running.
   */
  private async _open(
    call: Call,
    callerKey: string,
    lengthBytes: number,
    metadata: ReturnType<typeof tusHeaders.metadata>,
  ): Promise<ChunkedUploadRecord> {
    const { uploader } = call;
    const nowMs = await uploader.now();
    const { maxActivePerCaller } = uploader.settings;
    if ((await uploader.store.countActive(callerKey, nowMs)) >= maxActivePerCaller) {
      throw new ChunkedUploadLimitError({ limit: maxActivePerCaller });
    }
    const id = randomBytes(24).toString('base64url');
    const multipart = await this._startParts(call, id, metadata.values, lengthBytes);
    const record: ChunkedUploadRecord = {
      id,
      uploader: uploader.name,
      route: call.routeKey,
      owner: call.owner,
      callerKey,
      lengthBytes,
      offsetBytes: 0,
      metadata: metadata.values,
      rawMetadata: metadata.raw,
      state: 'uploading',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + uploader.settings.expiresInMs,
      ...(multipart === undefined ? {} : { multipart }),
    };
    try {
      await uploader.store.create(record);
    } catch (e) {
      await partCutter.discard(uploader, record);
      throw e;
    }
    if ((await uploader.store.countActive(callerKey, nowMs)) > maxActivePerCaller) {
      await uploader.store.remove(id);
      await partCutter.discard(uploader, record);
      throw new ChunkedUploadLimitError({ limit: maxActivePerCaller });
    }
    return record;
  }

  /**
   * Begins the multipart upload of an upload whose chunks go to the target bucket as parts (native
   * parts): a route of `as: 'bucket'` whose bucket has multipart uploads, for a file larger than
   * one part. `undefined` otherwise: the chunks are put together at the end.
   */
  private async _startParts(
    call: Call,
    id: string,
    metadata: Readonly<Record<string, string>>,
    lengthBytes: number,
  ): Promise<ChunkedUploadMultipart | undefined> {
    if (call.form !== 'bucket') {
      return undefined;
    }
    const bucket = call.uploader.target;
    const partBytes = partCutter.partBytesOf(bucket, lengthBytes);
    if (partBytes === undefined) {
      return undefined;
    }
    const finalKey = chunkAssembler.keyOf(call, { id, metadata, owner: call.owner });
    const key = stagedKey.isShared(id, finalKey) ? stagedKey.create(id) : finalKey;
    const contentType = chunkAssembler.contentTypeOf(metadata);
    const upload = await bucket.startMultipart(key, { contentType });
    return { key, uploadId: upload.uploadId, partBytes };
  }

  /**
   * A path without its trailing slashes; a scan from the end, linear in the path (the expression
   * `/\/+$/` is quadratic on a long run of slashes not at the end).
   */
  private _trimSlashes(path: string): string {
    let end = path.length;
    while (end > 0 && path.charCodeAt(end - 1) === 0x2f) {
      end--;
    }
    return path.slice(0, end);
  }

  /**
   * The key of an anonymous caller for the limit per caller: the address the call came from that
   * no header can change (`peer` of the core's `CallRequest`, the connection's remote address),
   * never `ip`, which a framework with a trust-proxy setting takes from the client's own
   * `X-Forwarded-For`, so a new header per request would be a new caller. Without a peer every
   * anonymous caller shares one key: no address is trusted then.
   */
  private _peerKey(call: Call): string {
    const peer = call.ctx.find(CALL_REQUEST)?.peer;
    return peer === undefined || peer === '' ? 'peer:unknown' : `peer:${peer}`;
  }

  /**
   * Runs the declared rules on `{ name, mediaType, sizeBytes }`.
   * @throws {ValidationError} 422.
   */
  private _checkDeclared(
    route: ChunkedRoute,
    metadata: Readonly<Record<string, string>>,
    sizeBytes: number,
  ): void {
    const declared = route.options.rules?.declared;
    if (declared === undefined) {
      return;
    }
    const input: Record<string, unknown> = { sizeBytes };
    const name = metadata['filename'] ?? metadata['name'];
    const mediaType = metadata['filetype'] ?? metadata['type'];
    if (name !== undefined) {
      input['name'] = name;
    }
    if (mediaType !== undefined) {
      input['mediaType'] = mediaType;
    }
    parseInput(input, declared);
  }

  /**
   * `HEAD` (and `GET`): where the upload stands. An upload whose every byte arrived but whose
   * completion never ran or failed (a 504 of the last chunk, a pod that died) is completed here
   * first, so a full `Upload-Offset` always means the file exists and the handler ran: a client
   * that reads a full offset as done sends nothing more (file-213). A completion running in
   * another call is left to it; a failed one answers its error, so the client tries again.
   */
  private async _head(call: Call): Promise<unknown> {
    await this._writing.get(call.request.params['uploadId'] ?? '');
    let record = await this._find(call);
    if (await this._canComplete(call, record)) {
      try {
        await this._complete(call, record);
      } catch (e) {
        if (!(e instanceof ChunkedUploadBusyError)) {
          throw e;
        }
      }
      record = await this._find(call);
    }
    const { response } = call;
    response.setStatus(200);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Upload-Offset', String(record.offsetBytes));
    response.setHeader('Upload-Length', String(record.lengthBytes));
    response.setHeader('Upload-Expires', tusHeaders.expires(record.expiresAtMs));
    if (record.rawMetadata !== undefined) {
      response.setHeader('Upload-Metadata', record.rawMetadata);
    }
    return undefined;
  }

  /** `DELETE`: removes the upload and its chunks; 204. */
  private async _terminate(call: Call): Promise<unknown> {
    const record = await this._find(call);
    const removed = await call.uploader.store.removeInactive(record.id, await call.uploader.now());
    if (removed === undefined && (await call.uploader.store.find(record.id)) !== undefined) {
      throw new ChunkedUploadBusyError();
    }
    await partCutter.discard(call.uploader, removed);
    call.response.setStatus(204);
    return undefined;
  }

  /**
   * `PATCH`: appends a chunk at the offset; the last one completes the upload and answers what
   * the handler returns. A repeat of the last chunk (the client lost the answer) is answered
   * again without writing it twice.
   */
  private async _patch(call: Call): Promise<unknown> {
    const id = call.request.params['uploadId'] ?? '';
    let written = (): void => undefined;
    const writing = new Promise<void>((resolve) => {
      written = resolve;
    });
    const before = this._writing.get(id);
    this._writing.set(id, writing);
    this._started++;
    const done = (): void => {
      written();
      if (this._writing.get(id) === writing) {
        this._writing.delete(id);
      }
    };
    try {
      // A chunk right behind another of the same upload starts once that one is written.
      await before;
      return await this._write(call, done);
    } finally {
      done();
    }
  }

  /** The chunk of `_patch`; `written` once its bytes are in the store (or it was refused). */
  private async _write(call: Call, written: () => void): Promise<unknown> {
    const { request, route, uploader } = call;
    const type = (request.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
    if (type !== CHUNK_MEDIA_TYPE) {
      throw new ChunkMediaTypeError({ contentType: type ?? '' });
    }
    const offset = tusHeaders.offset(request.headers['upload-offset']);
    const record = await this._find(call);
    const limitBytes = route.options.chunkSizeBytes;
    const direct = await this._writeDirect(call, written, record, offset);
    if (direct !== undefined) {
      return direct.answer;
    }
    const streamed = this._streamedOf(call, record, offset);
    if (streamed !== undefined) {
      return this._writeStream(call, written, record, streamed);
    }
    const stream = request.bodyStream;
    const bytes =
      stream === undefined ? this._bytesOf(request) : await this._readAll(stream, limitBytes);
    if (bytes.length > limitBytes) {
      throw new ChunkTooLargeError({ limitBytes });
    }
    const digest = createChunkDigest().update(bytes).digest('hex');
    if (offset !== record.offsetBytes) {
      return this._repeat(call, record, { offset, length: bytes.length, digest });
    }
    if (record.state !== 'uploading') {
      return bytes.length === 0 && (await this._canComplete(call, record))
        ? this._complete(call, record)
        : this._settled(call, record);
    }
    if (offset + bytes.length > record.lengthBytes) {
      throw new ChunkPastLengthError({ lengthBytes: record.lengthBytes });
    }
    if (bytes.length === 0) {
      return record.offsetBytes === record.lengthBytes
        ? this._complete(call, record)
        : this._accepted(call, record);
    }
    const expiresAtMs = (await uploader.now()) + uploader.settings.expiresInMs;
    const isAppended = await uploader.store.append(record.id, {
      startBytes: offset,
      bytes,
      digest,
      expiresAtMs,
    });
    written();
    if (!isAppended) {
      // Another call moved the offset first.
      const now = await this._find(call);
      return this._repeat(call, now, { offset, length: bytes.length, digest });
    }
    return this._appended(call, {
      ...record,
      offsetBytes: offset + bytes.length,
      expiresAtMs,
      lastStartBytes: offset,
      lastDigest: digest,
    });
  }

  /**
   * A chunk at the offset of an upload with native parts that fills a part, or ends the file: its
   * parts go to the bucket without the store (`directParts`, file-236). `undefined`, with nothing
   * read, for every other chunk: it goes to the store.
   */
  private async _writeDirect(
    call: Call,
    written: () => void,
    record: ChunkedUploadRecord,
    offset: number,
  ): Promise<{ readonly answer: unknown } | undefined> {
    const { request, route, uploader } = call;
    const limitBytes = route.options.chunkSizeBytes;
    const { bodyStream } = request;
    const bytes = bodyStream === undefined ? this._bytesOf(request) : undefined;
    // Without a `Content-Length` nobody knows whether the chunk fills a part.
    const sizeBytes = bytes?.length ?? Number(request.headers['content-length'] ?? 0);
    if (
      offset !== record.offsetBytes ||
      record.state !== 'uploading' ||
      sizeBytes > limitBytes ||
      !directParts.fits(record, offset, sizeBytes)
    ) {
      return undefined;
    }
    const expiresAtMs = (await uploader.now()) + uploader.settings.expiresInMs;
    const result = await directParts.write(uploader, record, {
      startBytes: offset,
      sizeBytes,
      stream: this._limited(bodyStream ?? Readable.from([bytes]), limitBytes),
      expiresAtMs,
    });
    if (result === undefined) {
      return undefined;
    }
    written();
    if (result.kind === 'lost') {
      const { sizeBytes: length, digest } = result;
      const now = await this._find(call);
      return { answer: await this._repeat(call, now, { offset, length, digest }) };
    }
    return { answer: await this._streamed(call, record, expiresAtMs, result) };
  }

  /**
   * The body and the store's streamed append of a chunk that is written as it arrives: a streamed
   * body (`@StreamBody`), a store with `appendStream`, the chunk at the upload's offset and the
   * upload taking chunks; `undefined` otherwise, and the chunk is read whole.
   */
  private _streamedOf(
    call: Call,
    record: ChunkedUploadRecord,
    offset: number,
  ): StreamedChunk | undefined {
    const stream = call.request.bodyStream;
    const store = call.uploader.store;
    const appendStream = store.appendStream?.bind(store);
    return stream === undefined ||
      appendStream === undefined ||
      offset !== record.offsetBytes ||
      record.state !== 'uploading'
      ? undefined
      : { stream, appendStream };
  }

  /**
   * A chunk at the offset of an upload that takes chunks, written as its bytes arrive
   * (`ChunkStore.appendStream`, file-234): a chunk cut by a kill or a client that went keeps the
   * bytes that arrived, and the client resumes after them, as with tus servers. A declared
   * `Content-Length` too large for the chunk or past the upload's length is refused before a byte
   * is written, as a whole chunk is; a body that turns out larger keeps the bytes before the limit.
   */
  private async _writeStream(
    call: Call,
    written: () => void,
    record: ChunkedUploadRecord,
    { stream, appendStream }: StreamedChunk,
  ): Promise<unknown> {
    const { request, route, uploader } = call;
    const limitBytes = route.options.chunkSizeBytes;
    const offset = record.offsetBytes;
    const declared = Number(request.headers['content-length'] ?? Number.NaN);
    if (Number.isSafeInteger(declared)) {
      if (declared > limitBytes) {
        throw new ChunkTooLargeError({ limitBytes });
      }
      if (offset + declared > record.lengthBytes) {
        throw new ChunkPastLengthError({ lengthBytes: record.lengthBytes });
      }
    }
    const expiresAtMs = (await uploader.now()) + uploader.settings.expiresInMs;
    const result = await appendStream(record.id, {
      startBytes: offset,
      bytes: this._limited(stream, limitBytes),
      expiresAtMs,
    });
    written();
    if (result === undefined) {
      // Another call moved the offset first; the stream was not read.
      const bytes = await this._readAll(stream, limitBytes);
      const digest = createChunkDigest().update(bytes).digest('hex');
      const now = await this._find(call);
      return this._repeat(call, now, { offset, length: bytes.length, digest });
    }
    return this._streamed(call, record, expiresAtMs, { ...result, shouldCut: true });
  }

  /**
   * After a chunk that was written as it arrived: a failure of its bytes is thrown (what came
   * before it is kept, the client finds it with `HEAD`), else the chunk is accepted.
   */
  private async _streamed(
    call: Call,
    record: ChunkedUploadRecord,
    expiresAtMs: number,
    result: ChunkStreamWritten & { readonly shouldCut: boolean },
  ): Promise<unknown> {
    const { uploader } = call;
    const { sizeBytes, shouldCut } = result;
    const offset = record.offsetBytes;
    const offsetBytes = offset + sizeBytes;
    if (result.failure !== undefined) {
      // The parts the kept bytes fill are cut now, as after a whole chunk, so they do not wait on
      // disk for the next one (file-250).
      if (
        shouldCut &&
        sizeBytes > 0 &&
        record.multipart !== undefined &&
        offsetBytes < record.lengthBytes
      ) {
        await partCutter.cutQuietly(uploader, { ...record, offsetBytes }, record.multipart);
      }
      throw BaseError.cast(result.failure);
    }
    if (result.isPastLength) {
      throw new ChunkPastLengthError({ lengthBytes: record.lengthBytes });
    }
    if (sizeBytes === 0) {
      return record.offsetBytes === record.lengthBytes
        ? this._complete(call, record)
        : this._accepted(call, record);
    }
    return this._appended(
      call,
      {
        ...record,
        offsetBytes,
        expiresAtMs,
        lastStartBytes: offset,
        lastDigest: result.digest,
      },
      shouldCut,
    );
  }

  /** After a chunk was appended: the parts it fills are cut, the last one completes the upload. */
  private async _appended(
    call: Call,
    next: ChunkedUploadRecord,
    shouldCut = true,
  ): Promise<unknown> {
    if (shouldCut && next.multipart !== undefined && next.offsetBytes < next.lengthBytes) {
      // The completion writes the parts of the last chunk itself.
      await partCutter.cutQuietly(call.uploader, next, next.multipart);
    }
    return next.offsetBytes === next.lengthBytes
      ? this._complete(call, next)
      : this._accepted(call, next);
  }

  /**
   * The bytes of a streamed chunk within `limitBytes`: past it `ChunkTooLargeError`, the bytes
   * before it handed on.
   * @yields {Uint8Array} The pieces of the chunk, in order.
   * @throws {ChunkTooLargeError} 413.
   */
  private async *_limited(
    stream: AsyncIterable<Uint8Array>,
    limitBytes: number,
  ): AsyncGenerator<Uint8Array> {
    let size = 0;
    for await (const piece of stream) {
      size += piece.length;
      if (size > limitBytes) {
        throw new ChunkTooLargeError({ limitBytes });
      }
      yield piece;
    }
  }

  /**
   * A streamed chunk read whole, within `limitBytes`, for a chunk the store cannot take as it
   * comes (a store without `appendStream`, a repeat, an upload being completed).
   * @throws {ChunkTooLargeError} 413.
   */
  private async _readAll(
    stream: AsyncIterable<Uint8Array>,
    limitBytes: number,
  ): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    for await (const piece of this._limited(stream, limitBytes)) {
      pieces.push(piece);
    }
    return pieces.length === 1 && pieces[0] !== undefined ? pieces[0] : Buffer.concat(pieces);
  }

  /**
   * The bytes of a chunk, whatever form the server gives them in: `rawBody` (the bytes as sent)
   * first, else the body as bytes, an `ArrayBuffer` or a text (UTF-8), as a server that took the
   * `application/offset+octet-stream` body for text hands it over; nothing without a body.
   */
  private _bytesOf(request: HttpRequest): Uint8Array {
    const { rawBody, body } = request;
    if (rawBody instanceof Uint8Array) {
      return rawBody;
    }
    if (body instanceof Uint8Array) {
      return body;
    }
    if (body instanceof ArrayBuffer) {
      return new Uint8Array(body);
    }
    return typeof body === 'string' ? Buffer.from(body, 'utf8') : new Uint8Array(0);
  }

  /**
   * A chunk at another offset: the repeat of the last chunk is answered as it was (an upload
   * whose handler failed is completed again, a finished one gets the kept answer of its
   * completion, one being completed is 423), anything else is 409.
   */
  private async _repeat(
    call: Call,
    record: ChunkedUploadRecord,
    { offset, length, digest }: SentChunk,
  ): Promise<unknown> {
    const isRepeat =
      record.lastStartBytes === offset &&
      record.lastDigest === digest &&
      offset + length === record.offsetBytes;
    if (!isRepeat) {
      throw new UploadOffsetMismatchError({ given: offset, offset: record.offsetBytes });
    }
    if (await this._canComplete(call, record)) {
      return this._complete(call, record);
    }
    if (record.state === 'done' && record.answer !== undefined) {
      return answerKeeper.replay(call.response, record.answer);
    }
    return this._settled(call, record);
  }

  /**
   * Whether every byte arrived and no call completes the upload: `uploading`, or `completing` with
   * a claim that ran out (the pod that held it died).
   */
  private async _canComplete(call: Call, record: ChunkedUploadRecord): Promise<boolean> {
    if (record.offsetBytes !== record.lengthBytes) {
      return false;
    }
    return (
      record.state === 'uploading' ||
      (record.state === 'completing' && (record.claimedUntilMs ?? 0) <= (await call.uploader.now()))
    );
  }

  /** An upload that takes no more chunks: done answers its offset, completing is 423. */
  private _settled(call: Call, record: ChunkedUploadRecord): Promise<unknown> {
    if (record.state === 'completing') {
      throw new ChunkedUploadBusyError();
    }
    return this._accepted(call, record);
  }

  /** 204 with the offset and the expiry. */
  private _accepted(call: Call, record: ChunkedUploadRecord): Promise<unknown> {
    call.response.setStatus(204);
    call.response.setHeader('Upload-Offset', String(record.offsetBytes));
    call.response.setHeader('Upload-Expires', tusHeaders.expires(record.expiresAtMs));
    return Promise.resolve(undefined);
  }

  /**
   * The upload of the address, when the caller may see it: its route, its owner, not expired.
   * @throws {ChunkedUploadNotFoundError} 404.
   */
  private async _find(call: Call): Promise<ChunkedUploadRecord> {
    const { uploader } = call;
    const id = call.request.params['uploadId'] ?? '';
    const record = id === '' ? undefined : await uploader.store.find(id);
    if (
      record?.route !== call.routeKey ||
      (record.owner !== undefined && record.owner !== call.owner)
    ) {
      throw new ChunkedUploadNotFoundError();
    }
    const now = await uploader.now();
    if (record.expiresAtMs <= now) {
      const removed = await uploader.store.removeInactive(id, now, true);
      if (removed !== undefined) {
        await partCutter.discard(uploader, removed);
        await uploadEvents.emit(uploader, 'expired', { uploader: uploader.name, ids: [id] });
      }
      throw new ChunkedUploadNotFoundError();
    }
    return record;
  }

  /**
   * Completes an upload whose every byte arrived, in one call of all the pods: puts the chunks
   * together (target bucket, buffer or temp file), checks the content rules, hands the file to the
   * handler. A failed rule removes the file and the upload (422); a failed handler removes the
   * file and gives the upload back, so a repeat of the last chunk completes it again.
   */
  private async _complete(call: Call, record: ChunkedUploadRecord): Promise<unknown> {
    const { uploader } = call;
    const nowMs = await uploader.now();
    const claimUntil = nowMs + uploader.settings.completionLeaseMs;
    const claim = randomBytes(18).toString('base64url');
    if (!(await uploader.store.claim(record.id, nowMs, claimUntil, claim))) {
      throw new ChunkedUploadBusyError();
    }
    let written: Written | undefined;
    let isDone = false;
    let mayDeleteObject = false;
    // Set when the content broke its rules (a property: the catch below reads it).
    const stage: { isRefused: boolean } = { isRefused: false };
    try {
      let probe: FileProbe;
      let checked: unknown;
      let storedType: string;
      try {
        written = await chunkAssembler.assemble(
          call,
          { ...record, completionClaim: claim },
          fileProber.headBytes,
        );
        probe = await fileProber.probe(written.head, written.sizeBytes);
        ({ storedType, checked } = await this._checkContent(call, record, written, probe));
      } catch (e) {
        // The parts or the chunks of native parts are gone or do not add up to the length, the
        // content contradicts its declared type or breaks the rules: a retry cannot complete it.
        stage.isRefused =
          e instanceof ChunkedUploadNotFoundError ||
          e instanceof ChunkedUploadCorruptError ||
          e instanceof FileTypeMismatchError ||
          e instanceof ValidationError;
        throw e;
      }
      // The claim is moved a lease on before the save and the handler; lost, another call has it.
      if (!(await claimKeeper.renew(uploader, record.id, claim))) {
        throw new ChunkedUploadBusyError();
      }
      // The save and the handler make no progress the deadline sees: a timer keeps the claim.
      const release = claimKeeper.hold(uploader, record.id, claim);
      let lookup: FileLookup | undefined;
      let file: ChunkedFile;
      let answer: unknown;
      try {
        written = await chunkAssembler.publish(call, record, written, storedType);
        lookup = await this._save(call, record, written, storedType);
        file = chunkAssembler.fileOf(call, record, written, {
          probe,
          checked,
          ...(lookup === undefined ? {} : { lookup }),
        });
        call.ctx.$leyyo.setInput(file);
        answer = await call.handler();
      } finally {
        release();
      }
      // With a file hook a handler that returns nothing answers the lookup of the new file.
      const result = answer === undefined ? lookup : answer;
      const status = result === undefined ? 204 : 200;
      const headers = { 'Upload-Offset': String(record.lengthBytes) };
      const kept = answerKeeper.keep(call, { status, headers }, result);
      if (
        !(await uploader.store.settleCompletion(record.id, claim, {
          kind: 'finish',
          expiresAtMs: (await uploader.now()) + uploader.settings.doneKeepMs,
          answer: kept,
        }))
      ) {
        await this._dropOrphan(call, record, lookup);
        throw new ChunkedUploadBusyError();
      }
      isDone = true;
      await chunkAssembler.dropStaged(call, written);
      await uploadEvents.emit(uploader, 'completed', uploadEvents.completedOf(record, file));
      call.response.setStatus(status);
      call.response.setHeader('Upload-Offset', headers['Upload-Offset']);
      log.debug('upload completed', { uploader: uploader.name, route: call.routeKey });
      return result;
    } catch (e) {
      if (stage.isRefused) {
        // The content broke its rules: a retry gives the same bytes, so the upload is gone.
        // Read again: the completion may have marked its multipart upload assembled.
        const now = (await uploader.store.find(record.id)) ?? record;
        mayDeleteObject = await uploader.store.settleCompletion(record.id, claim, {
          kind: 'discard',
        });
        if (mayDeleteObject) {
          await partCutter.discard(uploader, now, written?.isNative === true);
        }
      } else {
        // What was written goes while the claim is still held, before the upload is given back:
        // a retry that claims it after the release may write the same key.
        if (written !== undefined) {
          const isHeld = await claimKeeper.renew(uploader, record.id, claim).catch(() => false);
          await chunkAssembler.cleanUp(call, written, !isHeld);
          written = undefined;
        }
        await uploader.store
          .settleCompletion(record.id, claim, { kind: 'release' })
          .catch((failure: unknown) => {
            // The error of the completion goes to the client; the claim runs out on its own.
            log.warn('a failed completion could not give its upload back', {
              uploader: uploader.name,
              upload: record.id,
              error: failure,
            });
          });
      }
      throw e;
    } finally {
      if (written !== undefined) {
        await chunkAssembler.cleanUp(call, written, isDone || !mayDeleteObject);
      }
    }
  }

  /**
   * The claim ran out between `_save` and the finish, and another call took the upload over or
   * removed it. While the upload is there (taken over, or finished by the other call) the saved
   * file is the other call's too: `save` answers the same file for the upload's idempotency key.
   * Once the upload is gone nobody completes it: the file is deleted when the service shows it
   * still `newly` (no record claimed it, the handler's records included); otherwise, or without
   * `info` in the hook, it is left to the service's expiry of `newly` files and logged.
   */
  private async _dropOrphan(
    call: Call,
    record: ChunkedUploadRecord,
    lookup: FileLookup | undefined,
  ): Promise<void> {
    const { uploader } = call;
    if (lookup === undefined) {
      return;
    }
    const fields = { uploader: uploader.name, upload: record.id, file: lookup.id };
    try {
      if ((await uploader.store.find(record.id)) !== undefined) {
        return;
      }
      const { hook } = uploader;
      const info = hook.hasInfo ? await hook.info(lookup.id) : undefined;
      if (info?.state === 'newly' && info.owners.length === 0) {
        await hook.delete([lookup.id]);
        log.warn('the saved file of a completion that lost its claim was deleted', fields);
        return;
      }
      log.warn(
        'the saved file of a completion that lost its claim was left to the service',
        fields,
      );
    } catch (e) {
      log.warn('the saved file of a completion that lost its claim could not be removed', {
        ...fields,
        error: e,
      });
    }
  }

  /**
   * Saves the finished file through the uploader's file hook, when it has one: a `newly` file of
   * the file service, whose lookup is given. The upload's id is the idempotency key, so a repeat of
   * the last chunk after a failed handler gets the same file; with a target bucket the service is
   * told where the bytes are (`location`).
   */
  private async _save(
    call: Call,
    record: ChunkedUploadRecord,
    written: Written,
    mimeType: string,
  ): Promise<FileLookup | undefined> {
    const { uploader, route } = call;
    if (!uploader.hasHook) {
      return undefined;
    }
    const name = record.metadata['filename'] ?? record.metadata['name'] ?? record.id;
    const { ruleId } = route.options;
    return uploader.hook.save(chunkAssembler.contentOf(call, written), {
      name,
      mimeType,
      sizeBytes: written.sizeBytes,
      idempotencyKey: record.id,
      ...(ruleId === undefined ? {} : { ruleId }),
      ...(written.key === undefined
        ? {}
        : { location: { bucket: uploader.target.name, key: written.key } }),
    });
  }

  /**
   * The type the file is stored with (`fileProber.storedType` of the declared type and the type
   * its content shows: native parts started with the declared type, which the content must not
   * contradict; an assembled object was put with this type already), then the content rules, when
   * the route has them.
   * @throws {FileTypeMismatchError} 422, {ValidationError} 422.
   */
  private async _checkContent(
    call: Call,
    record: ChunkedUploadRecord,
    written: Written,
    probe: FileProbe,
  ): Promise<{ readonly storedType: string; readonly checked: unknown }> {
    const storedType = fileProber.storedType(
      chunkAssembler.declaredTypeOf(record.metadata),
      probe.mediaType,
    );
    const content = call.route.options.rules?.content;
    if (content === undefined) {
      return { storedType, checked: undefined };
    }
    const name = record.metadata['filename'] ?? record.metadata['name'];
    const whole = chunkAssembler.sourceOf(call, written);
    const source = {
      head: written.head,
      sizeBytes: written.sizeBytes,
      ...(name === undefined ? {} : { name }),
      content: whole.content,
      location: whole.location,
    };
    try {
      return {
        storedType,
        checked: await fileProber.check(content, source, call.route.options.probe ?? {}),
      };
    } finally {
      await whole.release();
    }
  }
}

/** The tus protocol of the routes of `@ChunkedUpload`. */
export const uploadFlow = new UploadFlow();
