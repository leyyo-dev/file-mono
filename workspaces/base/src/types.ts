import type { FileLookup } from '@leyyo/file-types';
import type { FileState } from './file-state.ts';

/**
 * The bytes of a file as a stream of chunks: a Node.js `Readable`, a web `ReadableStream` or any
 * async generator of `Uint8Array`s (a `Buffer` is one).
 */
export type FileContent = AsyncIterable<Uint8Array>;

/**
 * The record that keeps files: `urn` names the record's entity (its FQN, followed by its isolation
 * values for an isolated entity: `velo.shop.Order:t1`), `id` the record within it.
 * @example `{ urn: 'velo.shop.Product', id: '42' }`
 */
export interface FileOwner {
  readonly urn: string;
  readonly id: string;
}

/** A record claims files: it keeps them from now on, so the service must not let them expire. */
export interface FileClaim {
  readonly owner: FileOwner;
  /** The ids of the files; at least one. */
  readonly files: readonly string[];
}

/**
 * A record lets files go: it keeps them no more. Whether a file nobody keeps is deleted, and when,
 * is the service's business.
 */
export interface FileRelease {
  readonly owner: FileOwner;
  /** The ids of the files; missing for every file of the owner (a record deleted). */
  readonly files?: readonly string[];
}

/**
 * Where an upload put the bytes before `save`, when it wrote them to a bucket of `@leyyo/bucket`
 * first (a chunked upload with a target): a service that reads the same bucket takes them from
 * there instead of the stream.
 */
export interface FileLocation {
  /** The name of the bucket in `buckets` of `@leyyo/bucket`. */
  readonly bucket: string;
  /** The key of the object in the bucket. */
  readonly key: string;
}

/** What `save` knows of a new file besides its bytes. */
export interface FileSaveInput {
  /** The file name the client declared. */
  readonly name: string;
  /** The media type read from the content (its magic bytes), never the declared one. */
  readonly mimeType: string;
  /** The size in bytes, when it is known before the stream ends. */
  readonly sizeBytes?: number;
  /** The content encoding of the bytes (`gzip`), when they are stored encoded. */
  readonly encoding?: string;
  /**
   * A rule of the service the file falls under (who may read it, how long a `newly` file waits,
   * which sizes it keeps): an id only the service interprets; Leyyo passes it on.
   */
  readonly ruleId?: string;
  /**
   * The same key gives the same file: a repeated save (a retried upload) answers the file of the
   * first instead of making a second one.
   */
  readonly idempotencyKey?: string;
  /** Where the bytes are already, when an upload wrote them to a bucket first. */
  readonly location?: FileLocation;
}

/** What `replace` knows of the new content of a file. */
export interface FileReplaceInput {
  /** The media type of the new content. */
  readonly mimeType: string;
  /** A new file name; the old one stays when it is missing. */
  readonly name?: string;
  /** The version of the file the caller read (`info`): a file replaced meanwhile is a conflict. */
  readonly version: number;
  /** The same key gives the same result for a repeated replace. */
  readonly idempotencyKey?: string;
}

/** A part of a file's bytes, as an HTTP range: both ends inclusive, from 0. */
export interface FileRange {
  readonly startBytes: number;
  /** The last byte; the end of the file when it is missing. */
  readonly endBytes?: number;
}

/** What the service tells of a file besides its lookup (`info`). */
export interface FileInfo extends FileLookup {
  readonly state: FileState;
  /**
   * When it was saved (ISO 8601, UTC).
   * @see ISO 8601
   */
  readonly createdAt: string;
  /** Raised by every `replace`; `replace` names the version it read. */
  readonly version: number;
  /** The records that keep it; empty for a `newly` file. */
  readonly owners: readonly FileOwner[];
}
