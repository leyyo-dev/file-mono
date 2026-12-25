import { randomBytes } from 'node:crypto';

/** Where the objects of shared keys wait in the target bucket. */
const FOLDER = '.leyyo-chunked/';

/**
 * The keys of uploads whose `keyOf` gives a key without the upload's id. Such a key may hold the
 * object of an earlier upload, so the file is put together under a key of its own (staged) and
 * copied to the shared key only once its content passed the rules.
 */
class StagedKey {
  /** Whether another upload may give the same key: it does not hold the upload's id. */
  isShared(id: string, key: string): boolean {
    return !key.includes(id);
  }

  /** A new key to stage the object of an upload under, another one for each call. */
  create(id: string): string {
    return `${FOLDER}${id}-${randomBytes(6).toString('hex')}`;
  }

  /** Whether a key is one of `create`. */
  isStaged(key: string): boolean {
    return key.startsWith(FOLDER);
  }
}

/** The keys objects are staged under. */
export const stagedKey = new StagedKey();
