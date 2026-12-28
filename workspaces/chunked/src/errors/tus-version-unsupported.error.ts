import { ErrorDef, PreconditionFailedError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A request without `Tus-Resumable: 1.0.0`; the answer names the versions the server speaks
 * (`Tus-Version`).
 * @see https://tus.io/protocols/resumable-upload
 */
@ErrorDef(FQN, { message: 'Tus-Resumable {{version}} is not supported; the server speaks 1.0.0' })
export class TusVersionUnsupportedError extends PreconditionFailedError {}
