// leyyo-define:literal
const ITEMS = ['uploading', 'completing', 'done'] as const;
/**
 * Where a chunked upload stands: `uploading` takes chunks, `completing` is being put together and
 * checked (one call does it), `done` was handed to the handler and waits only for its expiry, so a
 * repeat of the last chunk is answered.
 */
export type ChunkedUploadState = (typeof ITEMS)[number];
/** Every value of `ChunkedUploadState`. */
export const ChunkedUploadStateItems: readonly [ChunkedUploadState, ...ChunkedUploadState[]] =
  ITEMS;
