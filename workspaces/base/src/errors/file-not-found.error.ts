import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The file service has no file of the id (`id` in the params): it never existed, expired as a
 * `newly` file nobody claimed, or was deleted. Thrown by the memory hook; an SDK may throw it too.
 */
@ErrorDef(FQN, { message: 'The file {{id}} was not found' })
export class FileNotFoundError extends NotFoundError {}
