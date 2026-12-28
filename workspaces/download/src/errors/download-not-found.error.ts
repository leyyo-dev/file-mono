import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The file a download names is not there: the file service has no file of the id, or the bucket
 * no object of the key. The id or the key is never in the params.
 */
@ErrorDef(FQN, { message: 'The file to download was not found' })
export class DownloadNotFoundError extends NotFoundError {}
