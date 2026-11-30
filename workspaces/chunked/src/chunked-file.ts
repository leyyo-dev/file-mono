import type { FileLookup } from '@leyyo/file';
import type { FileProbe } from '@leyyo/file-upload';
import type { ChunkedFileForm } from './chunked-file-form.ts';

/** What a route knows of an upload when it names its key (`keyOf`). */
export interface ChunkedUploadInfo {
  /** The id of the upload. */
  readonly id: string;
  /** The decoded `Upload-Metadata` (`filename`, `filetype`, ...). */
  readonly metadata: Readonly<Record<string, string>>;
  /** The caller who started it, when there was one. */
  readonly owner?: string | undefined;
}

/**
 * The finished file of a chunked upload, the input of the route's handler. Its form follows `as`
 * of the route: the key in the target bucket, the bytes, or a temp file.
 */
export interface ChunkedFile {
  /** The id of the upload. */
  readonly uploadId: string;
  /** How the file is handed over. */
  readonly form: ChunkedFileForm;
  /** The file name the client declared (`filename` of `Upload-Metadata`). */
  readonly name?: string | undefined;
  /** The media type read from the content (its magic bytes), never the declared one. */
  readonly mediaType: string;
  readonly sizeBytes: number;
  /** What the probe read from the content: the media type and, for an image, its size. */
  readonly probe: FileProbe;
  /** The instance of the content rules (`rules.content`), when the route has them. */
  readonly checked?: unknown;
  /** The decoded `Upload-Metadata`. */
  readonly metadata: Readonly<Record<string, string>>;
  /** The caller who started the upload, when there was one. */
  readonly owner?: string | undefined;
  /**
   * The file as the file service saved it, a `newly` file, when the uploader has a file hook
   * (`.hook(...)`); a record that keeps it sends its id (`FileRef`) and claims it so.
   */
  readonly lookup?: FileLookup;
  /** `bucket`: the key of the file in the target bucket. */
  readonly key?: string;
  /** `bucket`: the name of the target bucket. */
  readonly bucket?: string;
  /** `buffer`: the bytes. */
  readonly bytes?: Uint8Array;
  /**
   * `path`: the temp file (mode 0600), removed when the handler's call ends unless the handler
   * moved it (`moveTo`, or a rename of its own).
   */
  readonly path?: string;
  /**
   * `path`: moves the temp file to `destination` (a rename, a copy across devices), so it stays
   * after the call.
   */
  moveTo?(destination: string): Promise<void>;
}
