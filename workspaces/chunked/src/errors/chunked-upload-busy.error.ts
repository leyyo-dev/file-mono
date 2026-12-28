import { ErrorDef, LockedError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The upload is being put together and checked by another call (its last chunk arrived twice at
 * once); the client asks again a moment later.
 */
@ErrorDef(FQN, { message: 'The chunked upload is being completed' })
export class ChunkedUploadBusyError extends LockedError {}
