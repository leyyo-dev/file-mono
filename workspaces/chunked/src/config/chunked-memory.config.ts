import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The exception that lets a memory chunk store run outside `development` and `test`
 * (`FILE_CHUNKED_MEMORY_*`).
 */
@Config(FQN, { prefix: 'FILE_CHUNKED_MEMORY', onDemand: true })
export class ChunkedMemoryConfig {
  /**
   * `FILE_CHUNKED_MEMORY_REASON`: why a memory chunk store is fine in this environment (one pod, a
   * demo). Its uploads live in one process, so a chunk that reaches another pod is a 404 and a
   * restart loses every upload; without a reason it is refused outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
