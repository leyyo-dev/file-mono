import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * ffprobe did not read a file within `timeoutMs` (504): the storage was slow, or the file was made
 * to keep ffprobe busy. Its duration is not known, so no rule may take it for a file without one.
 */
@ErrorDef(FQN, { message: 'The file could not be probed in time' })
export class FileProbeTimeoutError extends GatewayTimeoutError {}
