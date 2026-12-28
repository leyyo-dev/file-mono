import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** A caller that has `maxActivePerCaller` uploads running already starts another one. */
@ErrorDef(FQN, { message: 'At most {{limit}} chunked uploads may run at once per caller' })
export class ChunkedUploadLimitError extends TooManyRequestsError {}
