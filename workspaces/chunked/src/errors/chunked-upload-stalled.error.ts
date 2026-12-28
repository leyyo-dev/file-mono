import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * Putting an upload together made no progress for `stallMs` (the uploader's `completionLeaseMs`):
 * no chunk was read or written and the storage did not answer. The upload is kept; a repeat of the
 * last chunk completes it again.
 */
@ErrorDef(FQN, { message: 'The chunked upload made no progress for {{stallMs}} ms' })
export class ChunkedUploadStalledError extends GatewayTimeoutError {}
