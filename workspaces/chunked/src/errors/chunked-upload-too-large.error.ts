import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** An upload whose `Upload-Length` is above the `maxSizeBytes` of its route (`Tus-Max-Size`). */
@ErrorDef(FQN, { message: 'An upload may have at most {{maxSizeBytes}} bytes' })
export class ChunkedUploadTooLargeError extends ContentTooLargeError {}
