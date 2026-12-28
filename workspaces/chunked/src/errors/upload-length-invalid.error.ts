import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A creation without an `Upload-Length` of whole bytes. A deferred length (`Upload-Defer-Length`)
 * is refused too: the rules check the size before a byte is sent.
 */
@ErrorDef(FQN, { message: 'Upload-Length must be a whole number of bytes' })
export class UploadLengthInvalidError extends BadRequestError {}
