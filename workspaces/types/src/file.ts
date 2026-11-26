import type { Pair, PairWrap, Portion } from '@leyyo/entity-types';

/**
 * A file as an entity keeps it: only its id, given by the file service behind the file hook of
 * `@leyyo/file`. Reads turn it into a `FilePair`.
 * @example `avatar: { id: 'f1' }`
 */
export interface FilePortion extends Portion {
  /** The id of the file in the file service. */
  id: string;
}

/**
 * A file as reads and uploads give it: `name` is its file name, `url` of `Pair` its link (made by
 * the file service: public, signed or behind its own checks). A field of the file itself (a width,
 * an alt text the service keeps) extends it: `interface ImagePair extends FilePair { width: number }`.
 * @example `{ id: 'f1', name: 'cover.jpg', mimeType: 'image/jpeg', sizeBytes: 48213, url: 'https://...' }`
 */
export interface FilePair extends Pair {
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
 * reads give it. The record stores `FilePortionWrap`, the same shape with the portion of the file.
 * @example `cover: { pair: { id: 'f1', name: 'cover.jpg', mimeType: 'image/jpeg', sizeBytes: 48213 }, custom: { caption: 'Front' } }`
 */
export type FileWrap<E = Record<string, unknown>> = PairWrap<FilePair, E>;

/**
 * A wrapped file as a record stores it and a write may send it: the portion of the file and the
 * values of its use. A write may send the `FileWrap` it read; only the id of its pair is kept.
 * @example `cover: { pair: { id: 'f1' }, custom: { caption: 'Front' } }`
 */
export interface FilePortionWrap<E = Record<string, unknown>> {
  /** The portion of the file. */
  pair: FilePortion;
  /** The values of this use of the file in the record; missing when it has none. */
  custom?: E;
}
