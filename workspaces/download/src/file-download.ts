import { defineInterceptor, DeveloperError, type HandlerContext } from '@leyyo/core';
import { fileNames, mediaTypes } from '@leyyo/file';
import {
  HTTP_REQUEST,
  HTTP_RESPONSE,
  httpDownload,
  type HttpRequest,
  type HttpResponseControl,
} from '@leyyo/server';
import { byteRanges, type ByteRange } from './byte-ranges.ts';
import { DownloadContentMismatchError } from './errors/download-content-mismatch.error.ts';
import { downloadSources, type DownloadSource } from './download-source.ts';
import { FQN } from './leyyo/namespace.ts';
import { zipWriter, type ZipEntry } from './zip/zip-writer.ts';
import type { FileProber } from '@leyyo/file-probe';

/** Whether the browser shows a file or saves it (`Content-Disposition`). */
export type DownloadDisposition = 'auto' | 'attachment' | 'inline';

/** The `Cache-Control` of a download by default: kept, but asked again every time (`ETag`). */
export const DOWNLOAD_CACHE_CONTROL = 'private, no-cache';

/** The options of `@FileDownload`, the name fixed or made from the handler's result. */
export interface FileDownloadOptions<R = never> {
  /**
   * The file name, first of all names (file-3): fixed, or made from the result and the input. A
   * name that cleaning leaves empty, or `undefined`, falls to the next: the name the handler
   * returned, the lookup's `name`, then `{service}-{yyyyMMdd-HHmmss}.{ext}`.
   */
  readonly fileName?: string | ((result: R, input: unknown) => string | undefined);
  /** The media type of the answer instead of the stored one (`application/octet-stream` without both). */
  readonly mediaType?: string;
  /**
   * `auto` (the default): `inline` only for types a browser shows safely (raster images, PDF;
   * `mediaTypes.isInlineSafe`), `attachment` otherwise; or one of them always. A zip is always an
   * attachment.
   */
  readonly disposition?: DownloadDisposition;
  /**
   * A file of the hook whose lookup has a signed HTTP(S) `url`: `redirect` (the default) answers
   * 302 to it, so the bytes never pass through the service; `stream` sends them through it, with
   * `content(id, range)` of the hook.
   */
  readonly mode?: 'redirect' | 'stream';
  /** The file hook of `{ id }` results (`fileHooks`), `main` by default. */
  readonly hook?: string;
  /** The bucket of key results (`buckets` of `@leyyo/bucket`), `main` by default. */
  readonly bucket?: string;
  /** `Cache-Control`; `private, no-cache` by default (`no-store` for a zip). */
  readonly cacheControl?: string;
  /**
   * Reads the first bytes before the answer (`@leyyo/file-probe`) and refuses a file whose content
   * is not of the stored media type (409, `DownloadContentMismatchError`): a file stored as PNG
   * that is HTML is never sent as PNG. Off by default: one more read of up to 512 KiB.
   */
  readonly checkContent?: boolean;
}

/** One call of a download route. */
interface Call {
  readonly ctx: HandlerContext;
  readonly options: FileDownloadOptions<unknown>;
  readonly request: HttpRequest;
  readonly response: HttpResponseControl;
  readonly member: string;
  readonly given: string | undefined;
}

/**
 * The bytes of a source, as `Uint8Array`s.
 * @yields {Uint8Array} Each chunk of the source.
 */
async function* bytesOf(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    yield chunk;
  }
}

/** The files of `@FileDownload`: one streamed with ranges and entity tags, several as one zip. */
class DownloadFlow {
  async run(
    ctx: HandlerContext,
    options: FileDownloadOptions<unknown>,
    handler: () => Promise<unknown>,
  ): Promise<unknown> {
    const result = await handler();
    const input = ctx.input;
    const given =
      typeof options.fileName === 'function' ? options.fileName(result, input) : options.fileName;
    const call: Call = {
      ctx,
      options,
      request: ctx.get(HTTP_REQUEST),
      response: ctx.get(HTTP_RESPONSE),
      member: `${ctx.host.name}.${ctx.member}`,
      given,
    };
    return Array.isArray(result) ? this._zip(call, result) : this._one(call, result);
  }

  /** One file: a redirect, 304, 206 or 200. */
  private async _one(call: Call, result: unknown): Promise<unknown> {
    const { options, request, response } = call;
    const isStream = options.mode === 'stream';
    const [source] = await downloadSources.find(
      [result],
      options,
      call.member,
      (lookup) => isStream || lookup.url === undefined || !/^https?:\/\//i.test(lookup.url),
    );
    if (source === undefined) {
      return undefined;
    }
    if (!isStream && source.url !== undefined) {
      // The service's signed link: the bytes never pass through here.
      response.setStatus(302);
      response.setHeader('Location', source.url);
      response.setHeader('Cache-Control', 'private, no-store');
      return undefined;
    }
    const mediaType = options.mediaType ?? source.mediaType;
    response.setHeader('ETag', source.etag);
    response.setHeader('Cache-Control', options.cacheControl ?? DOWNLOAD_CACHE_CONTROL);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Accept-Ranges', 'bytes');
    if (byteRanges.isNotModified(request.headers['if-none-match'], source.etag)) {
      response.setStatus(304);
      return undefined;
    }
    const range = byteRanges.isRangeValid(request.headers['if-range'], source.etag)
      ? byteRanges.parse(request.headers['range'], source.sizeBytes)
      : undefined;
    if (options.checkContent === true) {
      await this._check(source, mediaType);
    }
    const fileName = fileNames.of({
      given: call.given,
      handler: source.name,
      lookup: source.lookup?.name,
      mediaType,
    });
    httpDownload.attach(call.ctx, {
      fileName,
      contentType: mediaType,
      isInline: this._isInline(options.disposition, mediaType),
    });
    if (range === undefined) {
      response.setStatus(200);
      response.setHeader('Content-Length', String(source.sizeBytes));
    } else {
      response.setStatus(206);
      response.setHeader('Content-Range', byteRanges.contentRange(range, source.sizeBytes));
      response.setHeader('Content-Length', String(range.endBytes - range.startBytes + 1));
    }
    return bytesOf(await source.open(range));
  }

  /** Several files as one zip, streamed; every file is found before the first byte. */
  private async _zip(call: Call, items: readonly unknown[]): Promise<unknown> {
    const { options, response } = call;
    const sources = await downloadSources.find(items, options, call.member, () => true);
    const taken = new Set<string>();
    const named = sources.map((source) => ({
      source,
      name: fileNames.unique(
        fileNames.of({
          handler: source.name,
          lookup: source.lookup?.name,
          mediaType: source.mediaType,
        }),
        taken,
      ),
    }));
    httpDownload.attach(call.ctx, {
      fileName: fileNames.of({ given: call.given, mediaType: 'application/zip' }),
      contentType: 'application/zip',
      isInline: false,
    });
    response.setStatus(200);
    response.setHeader('Cache-Control', options.cacheControl ?? 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return zipWriter.write(this._entries(named));
  }

  /**
   * The entries of a zip; each file is opened when the archive reaches it.
   * @yields {ZipEntry} Each file, opened when it is reached.
   */
  private async *_entries(
    named: readonly { readonly source: DownloadSource; readonly name: string }[],
  ): AsyncGenerator<ZipEntry> {
    for (const { source, name } of named) {
      yield { name, content: await source.open(), sizeBytes: source.sizeBytes };
    }
  }

  /**
   * Whether the first bytes are of the media type: a type the prober reads must be the one it
   * finds; a type with magic bytes must have them.
   * @throws {DownloadContentMismatchError} 409.
   */
  private async _check(source: DownloadSource, mediaType: string): Promise<void> {
    if (source.sizeBytes === 0) {
      return;
    }
    const { fileProber } = await this._prober();
    const range: ByteRange = {
      startBytes: 0,
      endBytes: Math.min(fileProber.headBytes, source.sizeBytes) - 1,
    };
    const parts: Uint8Array[] = [];
    for await (const chunk of await source.open(range)) {
      parts.push(chunk);
    }
    const found = await fileProber.mediaType(Buffer.concat(parts));
    const stored = mediaTypes.baseOf(mediaType);
    const isUnknown = found === 'application/octet-stream';
    if ((!isUnknown && found !== stored) || (isUnknown && mediaTypes.hasSignature(stored))) {
      throw new DownloadContentMismatchError({ stored, found });
    }
  }

  /** `@leyyo/file-probe`, an optional peer. */
  private async _prober(): Promise<{ readonly fileProber: FileProber }> {
    try {
      return await import('@leyyo/file-probe');
    } catch (e) {
      throw DeveloperError.from(e, 'checkContent of @FileDownload needs @leyyo/file-probe', {
        $code: 'leyyo.file.download.probe-missing',
        hint: 'The first bytes are read by the prober of @leyyo/file-probe, an optional peer.',
        fix: 'npm i @leyyo/file-probe, or leave checkContent out.',
      });
    }
  }

  private _isInline(disposition: DownloadDisposition | undefined, mediaType: string): boolean {
    switch (disposition ?? 'auto') {
      case 'inline':
        return true;
      case 'attachment':
        return false;
      case 'auto':
        return mediaTypes.isInlineSafe(mediaType);
    }
  }
}

const downloadFlow = new DownloadFlow();

const def = defineInterceptor<FileDownloadOptions<unknown>>({
  fqn: FQN.of('FileDownload'),
  contexts: ['http'],
  // The result is written as the file, never sent as it is, so the route needs no `@Output`.
  tags: ['answers-result'],
  callback: (
    ctx: HandlerContext,
    options: FileDownloadOptions<unknown>,
    call: () => Promise<unknown>,
  ) => downloadFlow.run(ctx, options, call),
});

/** Checks the options as the decorator is made. */
function validate(options: FileDownloadOptions<unknown>): void {
  const fail = (option: string, expected: string): never => {
    throw new DeveloperError(
      'leyyo.file.download.invalid-option',
      `@FileDownload(...) takes ${option} as ${expected}`,
      { option, expected, fix: "@FileDownload({ mode: 'stream', disposition: 'attachment' })" },
    );
  };
  const modes: readonly string[] = ['redirect', 'stream'];
  if (options.mode !== undefined && !modes.includes(options.mode)) {
    fail('mode', "'redirect' or 'stream'");
  }
  const dispositions: readonly string[] = ['auto', 'attachment', 'inline'];
  if (options.disposition !== undefined && !dispositions.includes(options.disposition)) {
    fail('disposition', dispositions.join(', '));
  }
}

/**
 * Answers the file the handler names, streamed, never whole in memory: a file of the file hook
 * (`{ id }`, a `FileRef`) or a key of a bucket (a string), each with an optional `name`; a
 * list of them is one zip. The route's own decorators give the path and its security, which runs
 * first.
 *
 * The answer: the file name of file-3 in `Content-Disposition` (`attachment`, `inline` only for
 * safe types), the media type, `X-Content-Type-Options: nosniff`, `Cache-Control`, `ETag`,
 * `Content-Length` and `Accept-Ranges: bytes`; `If-None-Match` answers 304, `Range` 206 with
 * `Content-Range` (416 outside the file). A lookup with a signed link answers 302 to it unless
 * `mode: 'stream'`.
 *
 * ```ts
 * @Get('/:orderId/invoice')
 * @FileDownload({ fileName: (r: { no: string }) => `invoice-${r.no}.pdf` })
 * async invoice(input: OrderRef): Promise<FileRef & { no: string }> { ... }
 *
 * @Get('/:orderId/photos.zip')
 * @FileDownload({ fileName: 'photos.zip' })
 * photos(input: OrderRef): Promise<FileRef[]> { ... }
 * ```
 */
export const FileDownload = def.factory(<R>(options: FileDownloadOptions<R> = {}) => {
  validate(options as FileDownloadOptions<unknown>);
  return def.decorate(options as FileDownloadOptions<unknown>);
});
