import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The first bytes of a stored file do not match the media type it is kept with (`checkContent` of
 * `@FileDownload`): it is refused rather than sent under a type a browser would trust (409).
 */
@ErrorDef(FQN, { message: 'The file is kept as {{stored}} but its content is {{found}}' })
export class DownloadContentMismatchError extends ConflictError {}
