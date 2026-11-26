import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** A chunk larger than the `chunkSizeBytes` of its route. */
@ErrorDef(FQN, { message: 'A chunk may have at most {{limitBytes}} bytes' })
export class ChunkTooLargeError extends ContentTooLargeError {}
