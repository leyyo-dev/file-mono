import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The stored chunks or the assembled object of an upload do not add up to its length
 * (`lengthBytes`): the upload is removed, a repeat cannot complete it; the client uploads again.
 */
@ErrorDef(FQN, {
  message: 'The stored bytes of the upload do not match its length {{lengthBytes}}',
})
export class ChunkedUploadCorruptError extends ConflictError {}
