import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * An `Upload-Metadata` that is not a list of `key base64value` pairs with unique keys, or that
 * holds more than its limits (64 keys, 8 KiB in all).
 * @see https://tus.io/protocols/resumable-upload
 */
@ErrorDef(FQN, { message: 'Upload-Metadata is not valid' })
export class UploadMetadataInvalidError extends BadRequestError {}
