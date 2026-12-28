import {
  AUTH_CLAIMS,
  defineInterceptor,
  DeveloperError,
  Input,
  testResets,
  type AnyClass,
  type HandlerContext,
  type UniversalDecorator,
} from '@leyyo/core';
import { Post } from '@leyyo/common-http';
import { buckets } from '@leyyo/bucket';
import { fileHooks, type FileLookup } from '@leyyo/file';
import type { ProbeCheckOptions } from '@leyyo/file-probe';
import type { FileProbe } from '@leyyo/file-upload';
import { directFlow } from './direct-flow.ts';
import { FQN } from './leyyo/namespace.ts';

/** The largest upload by default: 1 GiB (`maxSizeBytes`). */
export const DIRECT_MAX_SIZE_BYTES = 1_073_741_824;
/** How long a signed upload link works by default: 15 minutes. */
export const DIRECT_LINK_TTL_SECONDS = 900;
/** Where the sent objects wait for their completion by default. */
export const DIRECT_INCOMING_PREFIX = 'incoming/';

/** What a route knows of an upload when it names the file's key (`keyOf`). */
export interface DirectUploadInfo {
  /** The id of the upload; the same for a repeated completion. */
  readonly uploadId: string;
  /** The file name the client declared, cleaned. */
  readonly name: string;
  /** The caller who signed it, when there was one. */
  readonly owner?: string | undefined;
}

/** The rules of an upload: one class for what the client declares, one for the content. */
export interface DirectUploadRules {
  /**
   * Checked on `{ name, mediaType, sizeBytes }` before a link is signed, and again at the end on
   * the object (its size, the media type the link bound): the validators of
   * `@leyyo/file-upload`, `@Max` of `@leyyo/rule-validator`. 422 when it fails.
   */
  readonly declared?: AnyClass;
  /**
   * Checked at the end on the object, by `fileProber.check` of `@leyyo/file-probe`: the media type
   * from its magic bytes, an image's size, a virus scan. A failure deletes the object (422).
   */
  readonly content?: AnyClass;
}

/** The options of `@DirectUpload`. */
export interface DirectUploadOptions {
  /**
   * The path below the class's base path: `POST <path>` signs a link, `POST <path>/:uploadId/complete`
   * completes the upload; `''` by default.
   */
  readonly path?: string;
  /** The bucket the files go to (`buckets` of `@leyyo/bucket`), `main` by default; it signs links. */
  readonly bucket?: string;
  /**
   * The file hook the finished files are saved through (`fileHooks`): the handler finds the
   * `FileLookup` in `file.lookup`. Without one the handler gets the key only.
   */
  readonly hook?: string;
  /** The largest file, declared and sent; 1 GiB by default. */
  readonly maxSizeBytes?: number;
  /** The rules of the declared values and of the content. */
  readonly rules?: DirectUploadRules;
  /** How long a link works, 1 to 604800 seconds; 15 minutes by default. */
  readonly linkTtlSeconds?: number;
  /**
   * Where the sent objects wait for their completion; `incoming/` by default. Give the bucket a
   * lifecycle rule that removes objects under it after a day, so uploads never completed go.
   */
  readonly incomingPrefix?: string;
  /**
   * The key of the finished file, the same for the same upload; `files/{uploadId}` by default.
   * Never under `incomingPrefix`.
   */
  readonly keyOf?: (upload: DirectUploadInfo) => string;
  /**
   * Who the caller is: only they complete the upload they signed (another gets 404). The `sub`
   * claim of the caller (`AUTH_CLAIMS`) by default; without a caller the id is the only key.
   */
  readonly owner?: (ctx: HandlerContext) => string | undefined;
  /** A rule of the file service, passed to `save` of the hook; only the service reads it. */
  readonly ruleId?: string;
  /** Options of `fileProber.check` (a scanner, ffprobe). */
  readonly probe?: ProbeCheckOptions;
}

/** The finished file of a direct upload, the input of the route's handler. */
export interface DirectFile {
  /** The id of the upload. */
  readonly uploadId: string;
  /** The name of the bucket. */
  readonly bucket: string;
  /** The key of the file in the bucket. */
  readonly key: string;
  /** The file name the client declared, cleaned. */
  readonly name: string;
  /** The media type read from the content (its magic bytes), never the declared one. */
  readonly mediaType: string;
  readonly sizeBytes: number;
  /** What the probe read from the content. */
  readonly probe: FileProbe;
  /** The instance of the content rules (`rules.content`), when the route has them. */
  readonly checked?: unknown;
  /** The caller who signed the upload, when there was one. */
  readonly owner?: string | undefined;
  /** The file as the service saved it, a `newly` file, when the route has a hook. */
  readonly lookup?: FileLookup;
}

/** The options of a route as the flow reads them, with their defaults. */
export interface DirectRoute {
  readonly options: DirectUploadOptions;
  readonly maxSizeBytes: number;
  readonly linkTtlSeconds: number;
  readonly incomingPrefix: string;
  readonly keyOf: (upload: DirectUploadInfo) => string;
  readonly owner: (ctx: HandlerContext) => string | undefined;
  /** For messages: the member. */
  readonly member: string;
}

/** The `sub` claim of the caller, the default owner. */
const ownerOfClaims = (ctx: HandlerContext): string | undefined => {
  const sub = ctx.find(AUTH_CLAIMS)?.['sub'];
  return typeof sub === 'string' && sub !== '' ? sub : undefined;
};

/** A whole number from `min` to `max`. */
const isCount = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** Checks the options as the decorator is made. */
function validate(options: DirectUploadOptions): void {
  const fail = (option: string, expected: string): never => {
    throw new DeveloperError(
      'leyyo.file.direct.invalid-option',
      `@DirectUpload(...) takes ${option} as ${expected}`,
      { option, expected, fix: "@DirectUpload({ bucket: 'uploads', maxSizeBytes: 104_857_600 })" },
    );
  };
  if (options.maxSizeBytes !== undefined && !isCount(options.maxSizeBytes, 1)) {
    fail('maxSizeBytes', 'a whole number of bytes, 1 or more');
  }
  if (options.linkTtlSeconds !== undefined && !isCount(options.linkTtlSeconds, 1, 604_800)) {
    fail('linkTtlSeconds', 'a whole number of seconds, 1 to 604800');
  }
  const prefix = options.incomingPrefix;
  if (prefix !== undefined && (prefix === '' || prefix.startsWith('/') || !prefix.endsWith('/'))) {
    fail('incomingPrefix', "a folder of the bucket ending with /, e.g. 'incoming/'");
  }
}

/** The checks of the routes at the start, and the tool that runs them. */
export interface DirectUploads {
  /**
   * Checks every route of `@DirectUpload`: its bucket is attached and signs links, its hook (when
   * it names one) is attached. `DirectUploadHost` runs it when the application gets ready; a test
   * calls it itself.
   * @throws {DeveloperError} `leyyo.file.direct.no-links`, `leyyo.bucket.not-found`,
   * `leyyo.file.hook.not-found`.
   */
  check(): void;
  /**
   * Checks the routes not checked yet: those of a class loaded in a ready hook after `check` ran.
   * `DirectUploadHost` runs it at `verify`; a route of a class loaded while the application runs
   * (a `@Lazy()` controller) is checked at its first call.
   * @throws {DeveloperError} like `check`.
   */
  checkLate(): void;
  /** Only for tests: forgets the routes. */
  $testReset(): void;
  /**
   * Members only this package uses.
   * @internal
   */
  readonly $leyyo: {
    add(route: DirectRoute): void;
    /** Checks a route unless it passed already. */
    checkOnce(route: DirectRoute): void;
  };
}

class DirectUploadsImpl implements DirectUploads {
  private readonly _routes: DirectRoute[] = [];
  /** The routes that passed. */
  private readonly _passed = new Set<DirectRoute>();
  readonly $leyyo = {
    add: (route: DirectRoute): void => {
      this._routes.push(route);
    },
    checkOnce: (route: DirectRoute): void => {
      this._checkOnce(route);
    },
  };

  check(): void {
    this._passed.clear();
    this.checkLate();
  }

  checkLate(): void {
    this._routes.forEach((r) => {
      this._checkOnce(r);
    });
  }

  $testReset(): void {
    this._routes.length = 0;
    this._passed.clear();
  }

  private _checkOnce(route: DirectRoute): void {
    if (!this._passed.has(route)) {
      const bucket = buckets.get(route.options.bucket);
      if (!bucket.hasLinks) {
        throw new DeveloperError(
          'leyyo.file.direct.no-links',
          `@DirectUpload of ${route.member} uploads to the bucket "${bucket.name}", which signs no links`,
          {
            route: route.member,
            bucket: bucket.name,
            hint: 'The client sends the bytes to a link the bucket signs (signUrl); a driver without links cannot take them.',
            fix: 'Use a bucket whose driver signs links (S3, MinIO, GCS, Azure; the file-system driver with link options), or @ChunkedUpload.',
          },
        );
      }
      if (route.options.hook !== undefined) {
        fileHooks.get(route.options.hook);
      }
      this._passed.add(route);
    }
  }
}

/** The routes of `@DirectUpload`, checked at the start. */
export const directUploads: DirectUploads = new DirectUploadsImpl();

testResets.register('leyyo.file.direct.routes', () => {
  directUploads.$testReset();
});

const def = defineInterceptor<DirectRoute>({
  fqn: FQN.of('DirectUpload'),
  contexts: ['http'],
  callback: async (ctx: HandlerContext, route: DirectRoute, call: () => Promise<unknown>) => {
    // Checked at the start already, unless the class was loaded later (a `@Lazy()` controller).
    directUploads.$leyyo.checkOnce(route);
    return directFlow.run(ctx, route, call);
  },
});

/**
 * Uploads straight to the bucket, so a large file never passes through the service: the decorator
 * adds two routes to the method. `POST <path>` takes `{ name, mediaType, sizeBytes }`
 * (`DirectUploadRequest`), checks it with the declared rules and answers a signed `PUT` link that
 * binds the media type and, where the driver can, the size (`DirectUploadLink`, 201). The client
 * sends the bytes there with its headers, then calls
 * `POST <path>/:uploadId/complete`: the object is checked (its size, the declared rules again, the content
 * rules through the probe), moved under its key, saved through the file hook when the route has
 * one, and the handler gets the `DirectFile`; what it returns is the answer, the lookup when it
 * returns nothing. Both routes run the security of the method and its class first.
 *
 * ```ts
 * @Controller({ path: '/covers' })
 * class CoverController {
 *   @DirectUpload({ bucket: 'media', hook: 'main', maxSizeBytes: 20_971_520, rules: { declared: CoverStart, content: CoverContent } })
 *   @Output('unknown')
 *   uploaded(file: DirectFile): Promise<void> { ... }
 * }
 * ```
 *
 * The method takes no route or `@Input` decorator of its own: the decorator gives them.
 */
export const DirectUpload = def.factory(
  (options: DirectUploadOptions = {}): UniversalDecorator<'method'> => {
    validate(options);
    const path = options.path ?? '';
    const parts = [Post(path), Post(`${path}/:uploadId/complete`), Input('unknown')];
    return (value, context) => {
      const route: DirectRoute = {
        options,
        maxSizeBytes: options.maxSizeBytes ?? DIRECT_MAX_SIZE_BYTES,
        linkTtlSeconds: options.linkTtlSeconds ?? DIRECT_LINK_TTL_SECONDS,
        incomingPrefix: options.incomingPrefix ?? DIRECT_INCOMING_PREFIX,
        keyOf: options.keyOf ?? ((u) => `files/${u.uploadId}`),
        owner: options.owner ?? ownerOfClaims,
        member: String(context.name),
      };
      for (const part of parts) {
        part(value, context);
      }
      def.decorate(route)(value, context);
      directUploads.$leyyo.add(route);
    };
  },
);
