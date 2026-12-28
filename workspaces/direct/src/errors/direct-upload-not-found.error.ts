import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A completion of an upload that is not there: never signed, not sent yet, of another caller, or
 * removed. The id is never in the params.
 */
@ErrorDef(FQN, { message: 'The upload was not found' })
export class DirectUploadNotFoundError extends NotFoundError {}
