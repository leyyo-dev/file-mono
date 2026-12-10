// leyyo-define:literal
const ITEMS = ['bucket', 'buffer', 'path'] as const;
/**
 * How the handler of a chunked upload gets the finished file: `bucket` its key in the target bucket
 * of the uploader, `buffer` its bytes in memory, `path` a temp file of its own.
 */
export type ChunkedFileForm = (typeof ITEMS)[number];
/** The largest file `as: 'buffer'` may hold in memory: 256 MiB. */
export const CHUNKED_BUFFER_MAX_BYTES = 268_435_456;
/** Every value of `ChunkedFileForm`. */
export const ChunkedFileFormItems: readonly [ChunkedFileForm, ...ChunkedFileForm[]] = ITEMS;
