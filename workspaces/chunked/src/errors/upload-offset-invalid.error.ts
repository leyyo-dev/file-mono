import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A chunk without an `Upload-Offset`, or with one that is not a whole number of bytes. */
@ErrorDef(FQN, { message: 'Upload-Offset must be a whole number of bytes' })
export class UploadOffsetInvalidError extends BadRequestError {}
