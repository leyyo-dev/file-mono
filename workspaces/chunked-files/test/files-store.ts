import {
  ChunkedFiles,
  type ChunkedFilesOptions,
  type FilesChunkStore,
} from '@leyyo/file-chunked-files';

let made = 0;

/**
 * A files chunk store made through the setup of the package (its factory is internal, so the
 * tests run on the built package too), attached to `chunkStores` under a name of its own that no
 * test uses.
 */
export function filesStoreOf(options: ChunkedFilesOptions): FilesChunkStore {
  made++;
  return ChunkedFiles.create(`files-test-${String(made)}`)
    .configure(options)
    .attach();
}
