import type { DisplayLookup, LookupWrap, BaseRef } from '@leyyo/entity-types';

/**
 * A file as an entity keeps it: only its id, given by the file service behind the file hook of
 * `@leyyo/file`. Reads turn it into a `FileLookup`.
 * @example `avatar: { id: 'f1' }`
 */
export interface FileRef extends BaseRef {
  /** The id of the file in the file service. */
  id: string;
}

/**
 * A file as reads and uploads give it: `name` is its file name, `url` of `DisplayLookup` its link (made by
 * the file service: public, signed or behind its own checks). A field of the file itself (a width,
 * an alt text the service keeps) extends it: `interface ImageLookup extends FileLookup { width: number }`.
 * @example `{ id: 'f1', name: 'cover.jpg', mimeType: 'image/jpeg', sizeBytes: 48213, url: 'https://...' }`
 */
export interface FileLookup extends DisplayLookup {
  /** The id of the file in the file service. */
  id: string;
  /** The media type read from its content, e.g. `image/png`. */
  mimeType: string;
  /** Its size in bytes. */
  sizeBytes: number;
  /** A link to a small preview, when the service makes one. */
  thumbUrl?: string;
}

/**
 * A file with what belongs to its use in one record (`custom`: a caption, an order, a role), as
 * reads give it. The record stores `FileRefWrap`, the same shape with the ref of the file.
 * @example `cover: { lookup: { id: 'f1', name: 'cover.jpg', mimeType: 'image/jpeg', sizeBytes: 48213 }, custom: { caption: 'Front' } }`
 */
export type FileWrap<E = Record<string, unknown>> = LookupWrap<FileLookup, E>;

/**
 * A wrapped file as a record stores it and a write may send it: the ref of the file and the
 * values of its use. A write may send the `FileWrap` it read; only the id of its lookup is kept.
 * @example `cover: { lookup: { id: 'f1' }, custom: { caption: 'Front' } }`
 */
export interface FileRefWrap<E = Record<string, unknown>> {
  /** The ref of the file. */
  lookup: FileRef;
  /** The values of this use of the file in the record; missing when it has none. */
  custom?: E;
}
