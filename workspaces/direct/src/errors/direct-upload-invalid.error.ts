import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A declaration of an upload whose field is missing or of another kind. */
@ErrorDef(FQN, { message: 'The field {{field}} of the upload must be {{expected}}' })
export class DirectUploadInvalidError extends BadRequestError {}
