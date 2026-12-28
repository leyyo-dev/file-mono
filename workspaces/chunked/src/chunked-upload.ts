import {
  ANSWERS_STEPS_TAG,
  AUTH_CLAIMS,
  defineInterceptor,
  DeveloperError,
  Input,
  type AnyClass,
  type HandlerContext,
  type UniversalDecorator,
} from '@leyyo/core';
import { BodyLimit, Delete, Get, Options, Patch, Post } from '@leyyo/common-http';
import type { ProbeCheckOptions } from '@leyyo/file-probe';
import { StreamBody } from '@leyyo/server';
import {
  CHUNKED_BUFFER_MAX_BYTES,
  ChunkedFileFormItems,
  type ChunkedFileForm,
} from './chunked-file-form.ts';
import type { ChunkedUploadInfo } from './chunked-file.ts';
import { CHUNKED_UPLOADER_DEFAULT_NAME, chunkedUploaders } from './chunked-uploader.ts';
import { FQN } from './leyyo/namespace.ts';
import { uploadFlow } from './upload-flow.ts';

export { CHUNKED_BUFFER_MAX_BYTES } from './chunked-file-form.ts';

/** The largest upload by default: 1 GiB (`maxSizeBytes`). */
export const CHUNKED_MAX_SIZE_BYTES = 1_073_741_824;

/** The rules of an upload: one class for what the client declares, one for the content. */
export interface ChunkedUploadRules {
  /**
   * Checked at the creation, before a byte is sent, on `{ name, mediaType, sizeBytes }` from
   * `Upload-Metadata` (`filename`, `filetype`) and `Upload-Length`: the validators of
   * `@leyyo/file-upload`, `@Max` of `@leyyo/rule-validator`. 422 when it fails.
   */
  readonly declared?: AnyClass;
  /**
   * Checked at the end on the content, by `fileProber.check` of `@leyyo/file-probe`: the media
   * type from the magic bytes, an image's size, a duration, a virus scan. A failure removes the
   * file and the upload, and answers 422.
   */
  readonly content?: AnyClass;
}

/** The options of `@ChunkedUpload`. */
export interface ChunkedUploadOptions {
  /**
   * The path below the class's base path: the creation is `POST <path>`, an upload is
   * `<path>/:uploadId` (`HEAD`, `PATCH`, `DELETE`); `''` by default.
   */
  readonly path?: string;
  /**
   * The largest chunk (`PATCH` body), in bytes; a larger one answers 413. It is the
   * `@BodyLimit` of the routes too, so it replaces the server's `bodyLimitBytes` for them, larger
   * or smaller. The client sends chunks
   * of at most this size (`chunkSize` of tus-js-client). Not the part size of the storage: the
   * chunks are put together and streamed into the bucket, whose driver picks its own parts (S3: 5
   * MiB at least, but the last).
   */
  readonly chunkSizeBytes: number;
  /** The largest upload (`Upload-Length`, `Tus-Max-Size`); 1 GiB by default. Required with `buffer`. */
  readonly maxSizeBytes?: number;
  /** The uploader of the route (`ChunkedUploader.create(name)`); `main` by default. */
  readonly uploader?: string;
  /**
   * How the handler gets the file: `bucket` (its key, the default when the uploader has a target
   * bucket), `buffer` (its bytes; at most 256 MiB) or `path` (a temp file; the default without a
   * target).
   */
  readonly as?: ChunkedFileForm;
  /** The rules of the declared values and of the content. */
  readonly rules?: ChunkedUploadRules;
  /** The key of the file in the target bucket; the id of the upload by default. */
  readonly keyOf?: (upload: ChunkedUploadInfo) => string;
  /**
   * Who the caller is: only they go on with or delete the upload they started. The `sub` claim of
   * the caller (`AUTH_CLAIMS`) by default; without a caller the address of the upload is its only
   * key, and the limit per caller counts by the client's address.
   */
  readonly owner?: (ctx: HandlerContext) => string | undefined;
  /**
   * A rule of the file service the files of the route fall under (who may read them, how long a
   * `newly` one waits), passed to `save` of the uploader's file hook; only the service reads it.
   */
  readonly ruleId?: string;
  /** Options of `fileProber.check` (a scanner, ffprobe). */
  readonly probe?: ProbeCheckOptions;
  /**
   * Whether the answer of the completion is kept with the finished upload (`doneKeepMs`, 1 hour
   * by default), so a repeat of the last chunk after a lost answer gets it again; `true` by
   * default. Set `false` when the handler answers a credential that must live in one place only
   * (a long-lived signed link, a token): a repeat then answers 204 with `Upload-Offset`.
   */
  readonly shouldKeepAnswer?: boolean;
}

/** The options of a route as the flow reads them, with their defaults. */
export interface ChunkedRoute {
  readonly options: ChunkedUploadOptions;
  readonly uploader: string;
  readonly maxSizeBytes: number;
  readonly owner: (ctx: HandlerContext) => string | undefined;
  /** For messages: the member, until the first call names the class too. */
  readonly member: string;
  /** Checks the route: at the start, or at the first call of a class loaded later. */
  readonly check: () => void;
}

/** The `sub` claim of the caller, the default owner. */
const ownerOfClaims = (ctx: HandlerContext): string | undefined => {
  const sub = ctx.find(AUTH_CLAIMS)?.['sub'];
  return typeof sub === 'string' && sub !== '' ? sub : undefined;
};

/** A whole number of at least 1. */
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Checks the options as the decorator is made. */
function validateOptions(given: ChunkedUploadOptions | undefined): void {
  const options = given ?? ({} as Partial<ChunkedUploadOptions>);
  const fail = (option: string, expected: string): never => {
    throw new DeveloperError(
      'leyyo.file.chunked.invalid-option',
      `@ChunkedUpload(...) takes ${option} as ${expected}`,
      {
        option,
        expected,
        fix: '@ChunkedUpload({ chunkSizeBytes: 8_388_608, maxSizeBytes: 104_857_600 })',
      },
    );
  };
  if (!isCount(options.chunkSizeBytes)) {
    fail('chunkSizeBytes', 'a whole number of bytes, 1 or more');
  }
  if (options.maxSizeBytes !== undefined && !isCount(options.maxSizeBytes)) {
    fail('maxSizeBytes', 'a whole number of bytes, 1 or more');
  }
  if (
    options.as !== undefined &&
    !(ChunkedFileFormItems as readonly string[]).includes(options.as)
  ) {
    fail('as', ChunkedFileFormItems.join(', '));
  }
  if (options.shouldKeepAnswer !== undefined && typeof options.shouldKeepAnswer !== 'boolean') {
    fail('shouldKeepAnswer', 'a boolean');
  }
  if (options.as === 'buffer') {
    if (options.maxSizeBytes === undefined || options.maxSizeBytes > CHUNKED_BUFFER_MAX_BYTES) {
      fail(
        'maxSizeBytes',
        `at most ${String(CHUNKED_BUFFER_MAX_BYTES)} with as: 'buffer', so an upload never fills the memory`,
      );
    }
  }
}

const def = defineInterceptor<ChunkedRoute>({
  fqn: FQN.of('ChunkedUpload'),
  contexts: ['http'],
  // The steps of tus (the creation, `HEAD`, a chunk, `DELETE`) answer with headers and no body,
  // so only the completion's answer is checked against `@Output`.
  tags: [ANSWERS_STEPS_TAG],
  callback: (ctx: HandlerContext, route: ChunkedRoute, call: () => Promise<unknown>) =>
    uploadFlow.run(ctx, route, call),
});

/**
 * Checks a route at the start, or at its first call when its class was loaded later (a `@Lazy()`
 * controller): its uploader exists, its chunk fits the store, and its form fits
 * the uploader. The body limit of the HTTP server is not checked: the routes read their bodies
 * within `@BodyLimit(chunkSizeBytes)`, which replaces the server's limits for them (file-254).
 */
function checkAtStart(route: ChunkedRoute): void {
  const uploader = chunkedUploaders.find(route.uploader);
  const where = `@ChunkedUpload of ${route.member}`;
  if (uploader === undefined) {
    throw new DeveloperError(
      'leyyo.file.chunked.uploader-missing',
      `${where} names the chunked uploader "${route.uploader}", which was never attached`,
      {
        route: route.member,
        uploader: route.uploader,
        hint: 'The sessions and the chunks of a route live in the store of its uploader; the application attaches it.',
        fix: `ChunkedUploader.create('${route.uploader}').attach(), with its store: ChunkedRecords.create().configure({ store: 'main' }).attach() of @leyyo/file-chunked-records.`,
      },
    );
  }
  const { chunkSizeBytes } = route.options;
  if (chunkSizeBytes > uploader.store.maxChunkBytes) {
    throw new DeveloperError(
      'leyyo.file.chunked.chunk-over-store',
      `${where} takes chunks of ${String(chunkSizeBytes)} bytes; the store ${uploader.store.name} keeps at most ${String(uploader.store.maxChunkBytes)}`,
      {
        route: route.member,
        chunkSizeBytes,
        maxChunkBytes: uploader.store.maxChunkBytes,
        hint: 'A chunk is one row or document of the store; its database limits its size.',
        fix: `@ChunkedUpload({ chunkSizeBytes: ${String(uploader.store.maxChunkBytes)} }) or less.`,
      },
    );
  }
  if (route.options.as === 'bucket' && !uploader.hasTarget) {
    throw new DeveloperError(
      'leyyo.file.chunked.no-target',
      `${where} hands over a key in a bucket, but the uploader "${uploader.name}" has no target`,
      {
        route: route.member,
        uploader: uploader.name,
        fix: `ChunkedUploader.create('${uploader.name}').target('files').attach(), or as: 'path' / 'buffer'.`,
      },
    );
  }
}

/**
 * Takes chunked, resumable uploads by the tus protocol 1.0 on a method of a controller: the
 * decorator adds the routes (`POST <path>` creates, `HEAD <path>/:uploadId` tells the offset,
 * `PATCH` takes a chunk, `DELETE` terminates; `GET` answers like `HEAD`; `OPTIONS` of both paths
 * tells `Tus-Version`, `Tus-Extension` and `Tus-Max-Size`), so front ends use
 * tus-js-client or Uppy. Every route runs the security of the method and its class first. The
 * sessions and the chunks live in the store of the route's uploader, shared by every pod; when
 * the last chunk arrives they are put together into the target bucket, a buffer or a temp file,
 * checked by the content rules, and the handler gets the `ChunkedFile`; what it returns is the
 * answer of that last `PATCH`. With a file hook on the uploader the file is saved through it first:
 * the handler finds its `FileLookup` in `file.lookup`, and a handler that returns nothing answers it.
 *
 * ```ts
 * @Controller({ path: '/avatars' })
 * class AvatarController {
 *   @ChunkedUpload({ chunkSizeBytes: 8_388_608, maxSizeBytes: 20_971_520, rules: { declared: AvatarStart, content: AvatarContent } })
 *   @Output(AvatarDto)
 *   uploaded(file: ChunkedFile): Promise<AvatarDto> { ... }
 * }
 * ```
 *
 * The method takes no route, `@Input` or `@BodyLimit` decorator of its own: the decorator gives
 * them, the body limit as `chunkSizeBytes` (a second `@BodyLimit` on the method is refused, one on
 * the class does not reach these routes).
 * @see https://tus.io/protocols/resumable-upload
 */
export const ChunkedUpload = def.factory(
  (options: ChunkedUploadOptions): UniversalDecorator<'method'> => {
    validateOptions(options);
    const path = options.path ?? '';
    const one = `${path}/:uploadId`;
    // A chunk comes as a stream, so its bytes are kept as they arrive (file-234). The routes read
    // bodies of at most one chunk, whatever the server's `bodyLimitBytes` (file-254): a chunk is the
    // raw body of a PATCH, with no framing around it, so no headroom is added.
    const parts = [
      Post(path),
      Options(path),
      Get(one),
      Patch(one),
      Delete(one),
      Options(one),
      Input('unknown'),
      StreamBody(),
      BodyLimit(options.chunkSizeBytes),
    ];
    return (value, context) => {
      const route: ChunkedRoute = {
        options,
        uploader: options.uploader ?? CHUNKED_UPLOADER_DEFAULT_NAME,
        maxSizeBytes: options.maxSizeBytes ?? CHUNKED_MAX_SIZE_BYTES,
        owner: options.owner ?? ownerOfClaims,
        member: String(context.name),
        check: () => {
          checkAtStart(route);
        },
      };
      for (const part of parts) {
        part(value, context);
      }
      def.decorate(route)(value, context);
      chunkedUploaders.$leyyo.onStart(route.check);
    };
  },
);
