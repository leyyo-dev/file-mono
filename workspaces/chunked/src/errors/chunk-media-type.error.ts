import { ErrorDef, UnsupportedMediaTypeError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A chunk not sent as `application/offset+octet-stream`.
 * @see https://tus.io/protocols/resumable-upload
 */
@ErrorDef(FQN, { message: 'A chunk is sent as application/offset+octet-stream' })
export class ChunkMediaTypeError extends UnsupportedMediaTypeError {}
