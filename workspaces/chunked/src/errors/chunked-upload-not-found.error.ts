import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * No chunked upload has the id of the address: it never existed, expired, was terminated, failed
 * its rules, or another caller started it (the owner of an upload is never told apart from a
 * missing one). The id is never put into the params: it is the capability of the upload.
 * @see https://tus.io/protocols/resumable-upload
 */
@ErrorDef(FQN, { message: 'The chunked upload was not found' })
export class ChunkedUploadNotFoundError extends NotFoundError {}
