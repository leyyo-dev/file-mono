import { createHash, randomBytes } from 'node:crypto';
import { logger, parseInput, ValidationError, type HandlerContext } from '@leyyo/core';
import {
  buckets,
  BucketObjectNotFoundError,
  type BucketBase,
  type BucketObjectInfo,
} from '@leyyo/bucket';
import { fileHooks, fileNames, type FileContent, type FilePair } from '@leyyo/file';
import type { DirectUploadLink } from '@leyyo/file-types';
import { fileProber } from '@leyyo/file-probe';
import { HTTP_REQUEST, HTTP_RESPONSE, type HttpResponseControl } from '@leyyo/server';
import type { DirectFile, DirectRoute } from './direct-upload.ts';
import { DirectUploadInvalidError } from './errors/direct-upload-invalid.error.ts';
import { DirectUploadNotFoundError } from './errors/direct-upload-not-found.error.ts';
import { DirectUploadTooLargeError } from './errors/direct-upload-too-large.error.ts';

const log = logger.named('leyyo.file.direct.DirectFlow');

/** The random part of an upload id: 24 bytes, base64url (192 bits). */
const ID = /^[A-Za-z0-9_-]{32}$/;
/** The folder of the objects of calls without a caller. */
const NO_OWNER = 'anonymous';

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
   * `POST <path>/:uploadId/complete`: checks the sent object, moves it under its key, saves it through the
   * hook and hands it to the handler. A repeat after the move finds the file under its key and
   * gets the same pair (the id is the idempotency key).
   */
  private async _complete(call: Call, ref: UploadRef): Promise<unknown> {
    const { route, bucket } = call;
    const incoming = this._incoming(call, ref.id);
    const key = route.keyOf({ uploadId: ref.id, name: ref.name, owner: call.owner });
    let info = await this._stat(bucket, incoming);
    let probe;
    let checked: unknown;
    if (info !== undefined) {
      probe = await this._checkObject(call, incoming, info, ref);
      checked = await this._checkContent(call, { key: incoming, info, ref, head: probe.head });
      await bucket.copy(incoming, key);
      await bucket.delete(incoming);
    } else {
      // A repeat: the object was moved by the first completion, whose answer was lost.
      info = await this._stat(bucket, key);
      if (info === undefined) {
        throw new DirectUploadNotFoundError();
      }
      probe = await this._probe(bucket, key, info);
    }
    const pair = await this._save(call, {
      key,
      ref,
      mimeType: probe.mediaType,
      sizeBytes: info.size,
    });
    const file: DirectFile = {
      uploadId: ref.id,
      bucket: bucket.name,
      key,
      name: ref.name,
      mediaType: probe.mediaType,
      sizeBytes: info.size,
      probe: { ...probe.probe, name: ref.name },
      ...(checked === undefined ? {} : { checked }),
      ...(call.owner === undefined ? {} : { owner: call.owner }),
      ...(pair === undefined ? {} : { pair }),
    };
    call.ctx.$leyyo.setInput(file);
    const answer = await call.handler();
    const result = answer === undefined ? pair : answer;
    call.response.setStatus(result === undefined ? 204 : 200);
    log.debug('direct upload completed', { bucket: bucket.name, sizeBytes: info.size });
    return result;
  }

  /**
   * The size and the declared rules on the object as it is: what the link bound (the media type)
   * and what was sent (the size). A failure deletes it.
   */
  private async _checkObject(
    call: Call,
    incoming: string,
    info: BucketObjectInfo,
    ref: UploadRef,
  ): Promise<Awaited<ReturnType<DirectFlow['_probe']>>> {
    const { route, bucket } = call;
    try {
      if (info.size > route.maxSizeBytes) {
        throw new DirectUploadTooLargeError({ maxSizeBytes: route.maxSizeBytes });
      }
      this._checkDeclared(route, ref.name, info.contentType, info.size);
      return await this._probe(bucket, incoming, info);
    } catch (e) {
      await bucket.delete(incoming);
      throw e;
    }
  }

  /**
   * The content rules through the probe, when the route has them; a failure deletes the object.
   * @throws {ValidationError} 422.
   */
  private async _checkContent(call: Call, sent: SentObject): Promise<unknown> {
    const { route, bucket } = call;
    const { key: incoming, info, ref, head } = sent;
    const content = route.options.rules?.content;
    if (content === undefined) {
      return undefined;
    }
    try {
      return await fileProber.check(
        content,
        {
          head,
          sizeBytes: info.size,
          name: ref.name,
          content: () => this._stream(bucket, incoming),
          location: await bucket.signUrl(incoming, { expiresInSeconds: 600 }),
        },
        route.options.probe ?? {},
      );
    } catch (e) {
      if (e instanceof ValidationError) {
        await bucket.delete(incoming);
      }
      throw e;
    }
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
        parts.push(chunk as Uint8Array);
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
  private async _save(call: Call, file: SavedFile): Promise<FilePair | undefined> {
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
    return fileHooks.get(route.options.hook).save(content, {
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
      yield chunk as Uint8Array;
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
