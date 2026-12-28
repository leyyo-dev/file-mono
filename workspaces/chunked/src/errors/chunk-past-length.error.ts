import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A chunk that would end past the declared length of its upload. */
@ErrorDef(FQN, { message: 'The chunk ends past the length {{lengthBytes}} of the upload' })
export class ChunkPastLengthError extends BadRequestError {}
