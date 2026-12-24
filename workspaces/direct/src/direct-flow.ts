import { createHash, randomBytes } from 'node:crypto';
import { logger, parseInput, ValidationError, type HandlerContext } from '@leyyo/core';
import {
  buckets,
  BucketConflictError,
  BucketObjectNotFoundError,
  type BucketBase,
  type BucketObjectInfo,
} from '@leyyo/bucket';
import { fileHooks, fileNames, type FileContent, type FileLookup } from '@leyyo/file';
import type { DirectUploadLink } from '@leyyo/file-types';
import { FileTypeMismatchError, fileProber } from '@leyyo/file-probe';
import { HTTP_REQUEST, HTTP_RESPONSE, type HttpResponseControl } from '@leyyo/server';
import type { DirectFile, DirectRoute } from './direct-upload.ts';
import { DirectUploadInvalidError } from './errors/direct-upload-invalid.error.ts';
import { DirectUploadNotFoundError } from './errors/direct-upload-not-found.error.ts';
import { DirectUploadKeyTakenError } from './errors/direct-upload-key-taken.error.ts';
import { DirectUploadTooLargeError } from './errors/direct-upload-too-large.error.ts';

const log = logger.named('leyyo.file.direct.DirectFlow');

/** The random part of an upload id: 24 bytes, base64url (192 bits). */
const ID = /^[A-Za-z0-9_-]{32}$/;
/** The folder of the objects of calls without a caller. */
const NO_OWNER = 'anonymous';
/** The suffix of the marker of a moved upload, beside its sent object. */
const DONE_SUFFIX = '.done';
/** The suffix of the copy a completion checks and moves; no link can write it. */
const HOLD_SUFFIX = '.hold';

/** One call of a route. */
interface Call {
  readonly ctx: HandlerContext;
  readonly route: DirectRoute;
  readonly bucket: BucketBase;
  readonly response: HttpResponseControl;
  readonly owner: string | undefined;
  readonly handler: () => Promise<unknown>;
}

/** An upload id taken apart: its random part and the name it carries. */
interface UploadRef {
  readonly id: string;
  readonly name: string;
}

/** An object sent to the bucket, as the content rules read it. */
interface SentObject {
  readonly key: string;
  readonly info: BucketObjectInfo;
  readonly ref: UploadRef;
  /** Its first bytes. */
  readonly head: Uint8Array;
}

/** A sent object that passed the checks, or the file a repeat found under its key. */
interface CheckedFile {
  readonly info: BucketObjectInfo;
  readonly probe: Awaited<ReturnType<DirectFlow['_probe']>>;
  /** The type it is stored with (`fileProber.storedType`), the type the hook saves. */
  readonly storedType: string;
  /** The instance of the content rules; `undefined` without them and on a repeat. */
  readonly checked: unknown;
}

/** A file moved under its key, as the hook saves it. */
interface SavedFile {
  readonly key: string;
  readonly ref: UploadRef;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/**
 * The two routes of `@DirectUpload`: the signed link (`POST <path>`) and the completion
 * (`POST <path>/:uploadId/complete`). Nothing is kept between them: the upload id carries the name, the
 * key of the sent object is made of the caller and the id, so another caller never finds it.
 */
class DirectFlow {
  async run(
    ctx: HandlerContext,
    route: DirectRoute,
    handler: () => Promise<unknown>,
  ): Promise<unknown> {
    const request = ctx.get(HTTP_REQUEST);
    const call: Call = {
      ctx,
      route,
      bucket: buckets.get(route.options.bucket),
      response: ctx.get(HTTP_RESPONSE),
      owner: route.owner(ctx),
      handler,
    };
    const uploadId = request.params['uploadId'];
    return uploadId === undefined
      ? this._sign(call, request.body)
      : this._complete(call, this._ref(uploadId));
  }

  /** `POST <path>`: checks the declaration and answers a signed link (201). */
  private async _sign(call: Call, body: unknown): Promise<DirectUploadLink> {
    const { route, bucket, response } = call;
    const declared = this._declaration(body);
    const name = fileNames.clean(declared.name);
    if (name === undefined) {
      throw new DirectUploadInvalidError({ field: 'name', expected: 'a file name' });
    }
    if (declared.sizeBytes > route.maxSizeBytes) {
      throw new DirectUploadTooLargeError({ maxSizeBytes: route.maxSizeBytes });
    }
    this._checkDeclared(route, name, declared.mediaType, declared.sizeBytes);
    const id = randomBytes(24).toString('base64url');
    // The exact size where the driver binds it; else the completion checks the size (Azure).
    const isSizeBound = bucket.canBindSize;
    const url = await bucket.signUrl(this._incoming(call, id), {
      method: 'put',
      contentType: declared.mediaType,
      expiresInSeconds: route.linkTtlSeconds,
      ...(isSizeBound ? { contentLengthBytes: declared.sizeBytes } : {}),
    });
    response.setStatus(201);
    response.setHeader('Cache-Control', 'no-store');
    return {
      uploadId: `${id}.${Buffer.from(name).toString('base64url')}`,
      url,
      method: 'PUT',
      headers: this._uploadHeaders(
        bucket,
        declared.mediaType,
        isSizeBound ? declared.sizeBytes : undefined,
      ),
      expiresAt: new Date(Date.now() + route.linkTtlSeconds * 1000).toISOString(),
    };
  }

  /**
   * The headers the uploader sends as they are, so a client needs no knowledge of the driver: the
   * media type always; on GCS the signed size range (`x-goog-content-length-range`); on Azure the
   * blob type a `put` through a SAS must name (`x-ms-blob-type`). `Content-Length` is never one:
   * the client sends the body, and a browser refuses to set it.
   */
  private _uploadHeaders(
    bucket: BucketBase,
    mediaType: string,
    sizeBytes: number | undefined,
  ): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': mediaType };
    if (bucket.tech === 'gcs' && sizeBytes !== undefined) {
      headers['x-goog-content-length-range'] = `${String(sizeBytes)},${String(sizeBytes)}`;
    }
    if (bucket.tech === 'azure') {
      headers['x-ms-blob-type'] = 'BlockBlob';
    }
    return headers;
  }

  /**
   * `POST <path>/:uploadId/complete`: moves the sent object under its key once it passed every
   * check, saves it through the hook and hands it to the handler. A repeat after the move (the
   * answer was lost) finds the file under its key and gets the same lookup (the id is the
   * idempotency key), but only for the caller whose upload it was: the move left a marker in the
   * caller's folder of the incoming prefix, and without it the repeat is 404, whatever `keyOf`
   * gives.
   */
  private async _complete(call: Call, ref: UploadRef): Promise<unknown> {
    const { route, bucket } = call;
    const incoming = this._incoming(call, ref.id);
    const key = route.keyOf({ uploadId: ref.id, name: ref.name, owner: call.owner });
    const sent = await this._stat(bucket, incoming);
    const moved = sent === undefined ? undefined : await this._move(call, incoming, key, ref);
    const file = moved ?? (await this._moved(call, incoming, key));
    const lookup = await this._save(call, {
      key,
      ref,
      mimeType: file.storedType,
      sizeBytes: file.info.size,
    });
    const { probe } = file;
    const done: DirectFile = {
      uploadId: ref.id,
      bucket: bucket.name,
      key,
      name: ref.name,
      mediaType: probe.mediaType,
      sizeBytes: file.info.size,
      probe: { ...probe.probe, name: ref.name },
      ...(file.checked === undefined ? {} : { checked: file.checked }),
      ...(call.owner === undefined ? {} : { owner: call.owner }),
      ...(lookup === undefined ? {} : { lookup }),
    };
    call.ctx.$leyyo.setInput(done);
    const answer = await call.handler();
    const result = answer === undefined ? lookup : answer;
    call.response.setStatus(result === undefined ? 204 : 200);
    log.debug('direct upload completed', { bucket: bucket.name, sizeBytes: file.info.size });
    return result;
  }

  /**
   * The first completion. The sent object is copied first to a key of this call that no link can
   * write (`{incoming}.{random}.hold`), and every check reads that copy: the size, the declared
   * rules, the type its content shows against the type the link bound, the content rules. Only the
   * checked copy is moved under the key, so bytes the link writes meanwhile never reach it (a copy
   * of an object is one version of it on every driver). A refusal deletes the sent object; the
   * marker of the move is written before the copy to the key, so a crash between them still lets
   * the repeat find the file. `undefined` when another completion moved it first (a repeat).
   */
  private async _move(
    call: Call,
    incoming: string,
    key: string,
    ref: UploadRef,
  ): Promise<CheckedFile | undefined> {
    const { bucket } = call;
    const hold = `${incoming}.${randomBytes(12).toString('base64url')}${HOLD_SUFFIX}`;
    try {
      await bucket.copy(incoming, hold);
    } catch (e) {
      if (e instanceof BucketObjectNotFoundError) {
        return undefined;
      }
      throw e;
    }
    try {
      const info = await bucket.stat(hold);
      let file: CheckedFile;
      try {
        file = await this._check(call, hold, info, ref);
      } catch (e) {
        if (this._isRefusal(e)) {
          await bucket.delete(incoming);
        }
        throw e;
      }
      const marker = `${incoming}${DONE_SUFFIX}`;
      const wasMarked = (await this._stat(bucket, marker)) !== undefined;
      if (!wasMarked) {
        await bucket.put(marker, new Uint8Array(0), {
          contentType: 'application/octet-stream',
        });
      }
      try {
        await bucket.copy(hold, key, { canOverwrite: false });
      } catch (e) {
        if (!(e instanceof BucketConflictError)) {
          throw e;
        }
        if (!wasMarked) {
          // The key held another file before this upload: it stays, and nothing claims it.
          await bucket.delete(marker);
          throw new DirectUploadKeyTakenError();
        }
        // Moved by a completion before (a repeat), whose file stays as it is.
        await bucket.delete(incoming);
        return undefined;
      }
      await bucket.delete(incoming);
      return file;
    } finally {
      await bucket.delete(hold).catch((e: unknown) => {
        log.warn('the checked copy of a direct upload could not be removed', {
          bucket: bucket.name,
          error: e,
        });
      });
    }
  }

  /**
   * A repeat: the file under its key, when the caller's folder has the marker of its move.
   * @throws {DirectUploadNotFoundError} 404 without the marker or the file.
   */
  private async _moved(call: Call, incoming: string, key: string): Promise<CheckedFile> {
    const { bucket } = call;
    const marker = await this._stat(bucket, `${incoming}${DONE_SUFFIX}`);
    const info = marker === undefined ? undefined : await this._stat(bucket, key);
    if (info === undefined) {
      throw new DirectUploadNotFoundError();
    }
    const probe = await this._probe(bucket, key, info);
    return {
      info,
      probe,
      storedType: fileProber.storedType(info.contentType, probe.mediaType),
      checked: undefined,
    };
  }

  /**
   * The checks of a sent object, on its checked copy: the size and the declared rules on the
   * object as it is (what the link bound: the media type; what was sent: the size), the type its
   * content shows against the bound type (`fileProber.storedType`), then the content rules.
   * @throws {DirectUploadTooLargeError} 413, {FileTypeMismatchError} 422, {ValidationError} 422.
   */
  private async _check(
    call: Call,
    hold: string,
    info: BucketObjectInfo,
    ref: UploadRef,
  ): Promise<CheckedFile> {
    const { route, bucket } = call;
    if (info.size > route.maxSizeBytes) {
      throw new DirectUploadTooLargeError({ maxSizeBytes: route.maxSizeBytes });
    }
    this._checkDeclared(route, ref.name, info.contentType, info.size);
    const probe = await this._probe(bucket, hold, info);
    const storedType = fileProber.storedType(info.contentType, probe.mediaType);
    const checked = await this._checkContent(call, { key: hold, info, ref, head: probe.head });
    return { info, probe, storedType, checked };
  }

  /** Whether an error of the checks refuses the object, so a retry with it is pointless. */
  private _isRefusal(e: unknown): boolean {
    return (
      e instanceof ValidationError ||
      e instanceof DirectUploadTooLargeError ||
      e instanceof FileTypeMismatchError
    );
  }

  /** The content rules through the probe, when the route has them. */
  private async _checkContent(call: Call, sent: SentObject): Promise<unknown> {
    const { route, bucket } = call;
    const { key, info, ref, head } = sent;
    const content = route.options.rules?.content;
    if (content === undefined) {
      return undefined;
    }
    return fileProber.check(
      content,
      {
        head,
        sizeBytes: info.size,
        name: ref.name,
        content: () => this._stream(bucket, key),
        location: await bucket.signUrl(key, { expiresInSeconds: 600 }),
      },
      route.options.probe ?? {},
    );
  }

  /** The media type and the image size from the first bytes of the object. */
  private async _probe(
    bucket: BucketBase,
    key: string,
    info: BucketObjectInfo,
  ): Promise<{
    readonly head: Uint8Array;
    readonly mediaType: string;
    readonly probe: Awaited<ReturnType<typeof fileProber.probe>>;
  }> {
    const parts: Uint8Array[] = [];
    if (info.size > 0) {
      const end = Math.min(fileProber.headBytes, info.size) - 1;
      for await (const chunk of (await bucket.get(key, { range: { start: 0, end } })).body) {
        parts.push(chunk);
      }
    }
    const head = Buffer.concat(parts);
    const probe = await fileProber.probe(head, info.size);
    return { head, mediaType: probe.mediaType, probe };
  }

  /**
   * Saves the file through the route's hook, when it has one; the service is told where the bytes
   * are (`location`) and reads them from the stream only if it needs them.
   */
  private async _save(call: Call, file: SavedFile): Promise<FileLookup | undefined> {
    const { route, bucket } = call;
    const { key, ref, mimeType, sizeBytes } = file;
    if (route.options.hook === undefined) {
      return undefined;
    }
    const content: FileContent = {
      // Opened only when the service reads it, so a service that takes `location` never streams.
      [Symbol.asyncIterator]: () => this._stream(bucket, key),
    };
    const { ruleId } = route.options;
    const hook = await fileHooks.opened(route.options.hook);
    return hook.save(content, {
      name: ref.name,
      mimeType,
      sizeBytes,
      idempotencyKey: ref.id,
      location: { bucket: bucket.name, key },
      ...(ruleId === undefined ? {} : { ruleId }),
    });
  }

  /**
   * The bytes of an object, opened when the first is read.
   * @yields {Uint8Array} Each chunk of the object.
   */
  private async *_stream(bucket: BucketBase, key: string): AsyncGenerator<Uint8Array> {
    for await (const chunk of (await bucket.get(key)).body) {
      yield chunk;
    }
  }

  /** What the storage knows of an object, or `undefined`. */
  private async _stat(bucket: BucketBase, key: string): Promise<BucketObjectInfo | undefined> {
    try {
      return await bucket.stat(key);
    } catch (e) {
      if (e instanceof BucketObjectNotFoundError) {
        return undefined;
      }
      throw e;
    }
  }

  /**
   * The key of the sent object: under the incoming prefix, the caller's folder (a hash of the
   * owner), then the id.
   */
  private _incoming(call: Call, id: string): string {
    const folder =
      call.owner === undefined
        ? NO_OWNER
        : createHash('sha256').update(call.owner).digest('base64url').slice(0, 22);
    return `${call.route.incomingPrefix}${folder}/${id}`;
  }

  /**
   * The id and the name of an upload id (`{id}.{name in base64url}`).
   * @throws {DirectUploadNotFoundError} for one of another form.
   */
  private _ref(uploadId: string): UploadRef {
    const dot = uploadId.indexOf('.');
    const id = uploadId.slice(0, dot);
    const name = fileNames.clean(
      Buffer.from(uploadId.slice(dot + 1), 'base64url').toString('utf8'),
    );
    if (dot < 0 || !ID.test(id) || name === undefined) {
      throw new DirectUploadNotFoundError();
    }
    return { id, name };
  }

  /**
   * The declaration of the body.
   * @throws {DirectUploadInvalidError} 400.
   */
  private _declaration(body: unknown): {
    readonly name: string;
    readonly mediaType: string;
    readonly sizeBytes: number;
  } {
    const record = (typeof body === 'object' && body !== null ? body : {}) as Record<
      string,
      unknown
    >;
    const { name, mediaType, sizeBytes } = record;
    if (typeof name !== 'string') {
      throw new DirectUploadInvalidError({ field: 'name', expected: 'a file name' });
    }
    if (typeof mediaType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) {
      throw new DirectUploadInvalidError({ field: 'mediaType', expected: 'a media type' });
    }
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
      throw new DirectUploadInvalidError({
        field: 'sizeBytes',
        expected: 'a whole number, 1 or more',
      });
    }
    return { name, mediaType: mediaType.toLowerCase(), sizeBytes };
  }

  /**
   * The declared rules, when the route has them.
   * @throws {ValidationError} 422.
   */
  private _checkDeclared(
    route: DirectRoute,
    name: string,
    mediaType: string,
    sizeBytes: number,
  ): void {
    const declared = route.options.rules?.declared;
    if (declared !== undefined) {
      parseInput({ name, mediaType, sizeBytes }, declared);
    }
  }
}

/** The routes of `@DirectUpload`. */
export const directFlow = new DirectFlow();
