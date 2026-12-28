import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The `Upload-Offset` of a chunk is not where the upload stands: the client lost track (a lost
 * answer, two tabs). It asks with `HEAD` and goes on from the offset it gets.
 * @see https://tus.io/protocols/resumable-upload
 */
@ErrorDef(FQN, {
  message: 'Upload-Offset {{given}} does not match the offset {{offset}} of the upload',
})
export class UploadOffsetMismatchError extends ConflictError {}
