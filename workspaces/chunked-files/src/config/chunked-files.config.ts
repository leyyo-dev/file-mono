import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Where the chunk stores on the file system keep their uploads (`FILE_CHUNKED_FILES_*`). */
@Config(FQN, { prefix: 'FILE_CHUNKED_FILES', onDemand: true })
export class ChunkedFilesConfig {
  /**
   * `FILE_CHUNKED_FILES_FOLDER`: the folder under which each store without a `folder` of its own
   * keeps its uploads, in a folder named after the store (`<folder>/main`). Pods share it only on a
   * shared volume.
   */
  @Field('string | undefined')
  folder?: string;
}
