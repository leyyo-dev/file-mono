import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A completion whose key already holds another file (a `keyOf` that gives a key in use): the file
 * there stays as it is, and the upload is not moved. The key is never in the params.
 */
@ErrorDef(FQN, { message: 'Another file is already stored under the key of the upload' })
export class DirectUploadKeyTakenError extends ConflictError {}
