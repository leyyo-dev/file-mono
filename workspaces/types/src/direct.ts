/**
 * What a client declares to upload straight to the bucket (`@DirectUpload` of
 * `@leyyo/file-direct`): checked by the route's rules before a link is signed.
 * @example `{ name: 'cover.jpg', mediaType: 'image/jpeg', sizeBytes: 48213 }`
 */
export interface DirectUploadRequest {
  /** The file name. */
  name: string;
  /** The media type the client will send; the link binds it. */
  mediaType: string;
  /** The size in bytes the client will send. */
  sizeBytes: number;
}

/**
 * A signed link to upload one file straight to the bucket: the client sends the bytes with
 * `method` to `url`, with `headers`, before `expiresAt`, then completes the upload with `uploadId`.
 * @example `{ uploadId: 'q3…Y.Y292ZXIuanBn', url: 'https://…', method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, expiresAt: '2026-11-27T14:45:00.000Z' }`
 */
export interface DirectUploadLink {
  /** The id the completion names: `POST <path>/{uploadId}/complete`. */
  uploadId: string;
  /** Where the bytes go. */
  url: string;
  /** Always `PUT`. */
  method: 'PUT';
  /**
   * The headers the upload sends as they are: the media type the link binds, and what the storage
   * needs besides (`x-goog-content-length-range` on GCS, `x-ms-blob-type` on Azure).
   */
  headers: Record<string, string>;
  /**
   * When the link stops working (ISO 8601, UTC).
   * @see ISO 8601
   */
  expiresAt: string;
}
