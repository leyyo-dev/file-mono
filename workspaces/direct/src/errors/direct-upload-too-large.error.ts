import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A file over the `maxSizeBytes` of its route, declared or sent. */
@ErrorDef(FQN, { message: 'An upload may have at most {{maxSizeBytes}} bytes' })
export class DirectUploadTooLargeError extends ContentTooLargeError {}
