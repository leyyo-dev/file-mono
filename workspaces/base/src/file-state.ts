// leyyo-define:literal
const ITEMS = ['newly', 'claimed'] as const;
/**
 * Where a file stands in the file service: `newly` after its upload, until a record claims it (the
 * service lets a `newly` file nobody claimed expire, on its own terms); `claimed` while at least one
 * record keeps it.
 */
export type FileState = (typeof ITEMS)[number];
/** Every value of `FileState`. */
export const FileStateItems: readonly [FileState, ...FileState[]] = ITEMS;
