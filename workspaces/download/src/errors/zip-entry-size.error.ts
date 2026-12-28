import { ErrorDef, InternalServerError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A zip entry whose content is not of the size it was given (the stored file changed, the service
 * told another size), or that passes 4 GiB in an archive written without ZIP64. Thrown while the
 * archive streams, so it ends the answer.
 */
@ErrorDef(FQN, { message: 'The zip entry {{name}} has {{sizeBytes}} bytes, not what it was given' })
export class ZipEntrySizeError extends InternalServerError {}
