import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * An export of more rows than a sheet holds (1,048,576 with the header). Thrown while the file
 * streams, so it ends the answer; a list that large is exported as CSV.
 */
@ErrorDef(FQN, { message: 'A sheet holds at most {{limit}} rows' })
export class XlsxRowLimitError extends ContentTooLargeError {}
