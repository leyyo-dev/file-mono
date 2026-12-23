import {
  ChunkedRecords,
  type ChunkedRecordsOptions,
  type RecordsChunkStore,
} from '@leyyo/file-chunked-records';

let made = 0;

/**
 * A records chunk store made through the setup of the package (its factory is internal, so the
 * tests run on the built package too), attached to `chunkStores` under a name of its own that no
 * test uses.
 */
export function recordsStoreOf(options: ChunkedRecordsOptions = {}): RecordsChunkStore {
  made++;
  return ChunkedRecords.create(`records-test-${String(made)}`)
    .configure(options)
    .attach();
}
