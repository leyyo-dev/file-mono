import { createHash } from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import type { BucketBase, BucketObjectNotFoundError, BucketPool } from '@leyyo/bucket';
import { fileHooks, type FileHook, type FileLookup } from '@leyyo/file';
import type { ByteRange } from './byte-ranges.ts';
import { DownloadNotFoundError } from './errors/download-not-found.error.ts';

/**
 * One file a handler of `@FileDownload` names: a key of a bucket (a string, or `{ key, name? }`)
 * or a file of the file hook (`{ id, name? }`: a `FileRef`, a `FileLookup`). `name` is the name
 * the handler gives the file; it wins over the lookup's.
 */
export type DownloadItem =
  | string
  | { readonly key: string; readonly name?: string | undefined }
  | { readonly id: string; readonly name?: string | undefined };

/** What a handler of `@FileDownload` returns: one file, or several sent as one zip. */
export type DownloadResult = DownloadItem | readonly DownloadItem[];

/** Where the files of a route are: its hook and its bucket, by name. */
export interface DownloadPlaces {
  /** The file hook of `{ id }` items, `main` by default. */
  readonly hook?: string | undefined;
  /** The bucket of keys, `main` by default. */
  readonly bucket?: string | undefined;
}

/** A file found, ready to be read. */
export interface DownloadSource {
  /** The name the handler gave. */
  readonly name: string | undefined;
  /** The lookup of a file of the hook. */
  readonly lookup: FileLookup | undefined;
  readonly sizeBytes: number;
  /** The stored media type. */
  readonly mediaType: string;
  /** A strong entity tag, quoted. */
  readonly etag: string;
  /** The signed link of the lookup, when it has one over HTTP(S). */
  readonly url: string | undefined;
  /** Opens the bytes, or a range of them. */
  open(range?: ByteRange): Promise<AsyncIterable<Uint8Array>>;
}

/** An item checked: a key or an id. */
type Named =
  | { readonly key: string; readonly name: string | undefined }
  | { readonly id: string; readonly name: string | undefined };

/** A bucket and the error class of a missing object, from the optional peer. */
interface LoadedBucket {
  readonly bucket: BucketBase;
  readonly missing: typeof BucketObjectNotFoundError;
}

/** Finds the files a download names. */
export interface DownloadSources {
  /**
   * The files of the items, in their order: the lookups of the hook's files in one `lookups` call,
   * the keys of the bucket by `stat`.
   * @throws {DownloadNotFoundError} for a file the service or the bucket lacks.
   * @throws {DeveloperError} `leyyo.file.download.invalid-result` for an item of another shape,
   * `leyyo.file.download.no-content` for a hook without `content` when the bytes are needed,
   * `leyyo.file.download.bucket-missing` without `@leyyo/bucket`.
   */
  find(
    items: readonly unknown[],
    places: DownloadPlaces,
    member: string,
    needsContent: (lookup: FileLookup) => boolean,
  ): Promise<DownloadSource[]>;
}

class DownloadSourcesImpl implements DownloadSources {
  async find(
    items: readonly unknown[],
    places: DownloadPlaces,
    member: string,
    needsContent: (lookup: FileLookup) => boolean,
  ): Promise<DownloadSource[]> {
    const named = items.map((i) => this._named(i, member));
    const ids = named.flatMap((i) => ('id' in i ? [i.id] : []));
    const byId = new Map<string, FileLookup>();
    let hook: FileHook | undefined;
    if (ids.length > 0) {
      hook = await fileHooks.opened(places.hook);
      for (const lookup of await hook.lookups([...new Set(ids)])) {
        byId.set(lookup.id, lookup);
      }
    }
    const bucket = named.some((i) => 'key' in i) ? await this._bucket(places.bucket) : undefined;
    const found: DownloadSource[] = [];
    for (const item of named) {
      if ('id' in item) {
        const lookup = byId.get(item.id);
        if (lookup === undefined || hook === undefined) {
          throw new DownloadNotFoundError();
        }
        found.push(
          await this._ofLookup(hook, lookup, {
            name: item.name,
            needsContent: needsContent(lookup),
            member,
          }),
        );
      } else if (bucket !== undefined) {
        found.push(await this._ofKey(bucket, item.key, item.name));
      }
    }
    return found;
  }

  /** The item as a key or an id. */
  private _named(item: unknown, member: string): Named {
    if (typeof item === 'string' && item !== '') {
      return { key: item, name: undefined };
    }
    if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>;
      const name = typeof record['name'] === 'string' ? record['name'] : undefined;
      if (typeof record['id'] === 'string' && record['id'] !== '') {
        return { id: record['id'], name };
      }
      if (typeof record['key'] === 'string' && record['key'] !== '') {
        return { key: record['key'], name };
      }
    }
    throw new DeveloperError(
      'leyyo.file.download.invalid-result',
      `${member} answers a download with neither a key nor a file`,
      {
        target: member,
        given: item === null ? 'null' : typeof item,
        hint: '@FileDownload sends what the handler names: a bucket key (a string or { key, name }), a file of the hook ({ id, name }: a FileRef), or a list of them as one zip.',
        fix: 'return { id: order.invoice.id } or return `invoices/${order.id}.pdf`',
      },
    );
  }

  private async _ofLookup(
    hook: FileHook,
    lookup: FileLookup,
    use: {
      readonly name: string | undefined;
      readonly needsContent: boolean;
      readonly member: string;
    },
  ): Promise<DownloadSource> {
    const { name, needsContent, member } = use;
    if (needsContent && !hook.hasContent) {
      throw new DeveloperError(
        'leyyo.file.download.no-content',
        `${member} streams a file of the hook "${hook.name}", which gives no content`,
        {
          target: member,
          hook: hook.name,
          hint: 'A file is streamed through the service with content(id, range) of its hook; a hook without it can only send its signed link.',
          fix: "Leave mode: 'stream' out to answer the lookup's link (302), or use a hook whose service gives content (hasContent).",
        },
      );
    }
    const version = hook.hasInfo ? (await hook.info(lookup.id))?.version : undefined;
    const tag = createHash('sha256')
      .update(`${lookup.id}\n${String(version ?? lookup.sizeBytes)}\n${lookup.mimeType}`)
      .digest('base64url')
      .slice(0, 27);
    const url =
      lookup.url !== undefined && /^https?:\/\//i.test(lookup.url) ? lookup.url : undefined;
    return {
      name,
      lookup,
      sizeBytes: lookup.sizeBytes,
      mediaType: lookup.mimeType,
      etag: `"${tag}"`,
      url,
      open: (range) =>
        hook.content(
          lookup.id,
          range === undefined
            ? undefined
            : { startBytes: range.startBytes, endBytes: range.endBytes },
        ),
    };
  }

  private async _ofKey(
    bucket: LoadedBucket,
    key: string,
    name: string | undefined,
  ): Promise<DownloadSource> {
    let info;
    try {
      info = await bucket.bucket.stat(key);
    } catch (e) {
      if (e instanceof bucket.missing) {
        throw new DownloadNotFoundError();
      }
      throw e;
    }
    return {
      name,
      lookup: undefined,
      sizeBytes: info.size,
      mediaType: info.contentType,
      etag: `"${info.etag}"`,
      url: undefined,
      open: async (range) =>
        (
          await bucket.bucket.get(
            key,
            range === undefined ? {} : { range: { start: range.startBytes, end: range.endBytes } },
          )
        ).body,
    };
  }

  /** The bucket of the name, from `@leyyo/bucket`, an optional peer. */
  private async _bucket(name: string | undefined): Promise<LoadedBucket> {
    let loaded: {
      readonly buckets: BucketPool;
      readonly BucketObjectNotFoundError: typeof BucketObjectNotFoundError;
    };
    try {
      loaded = await import('@leyyo/bucket');
    } catch (e) {
      throw DeveloperError.from(
        e,
        'A download names a bucket key, but @leyyo/bucket is not installed',
        {
          $code: 'leyyo.file.download.bucket-missing',
          hint: 'Keys are read from a bucket of @leyyo/bucket, an optional peer of @leyyo/file-download.',
          fix: 'npm i @leyyo/bucket and a driver, or answer files of the file hook ({ id }).',
        },
      );
    }
    return { bucket: loaded.buckets.get(name), missing: loaded.BucketObjectNotFoundError };
  }
}

/** Finds the files a download names. */
export const downloadSources: DownloadSources = new DownloadSourcesImpl();
