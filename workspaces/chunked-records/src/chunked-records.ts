import { DeveloperError } from '@leyyo/core';
import { chunkStores } from '@leyyo/file-chunked';
import { recordsChunkStore } from './records-chunk-store.ts';
import type { RecordsChunkStore, RecordsChunkStoreOptions } from './types.ts';

/** The settings of the store of chunked uploads on `@leyyo/record`. */
export type ChunkedRecordsOptions = RecordsChunkStoreOptions;

/**
 * The setup of the store of chunked uploads on the system records of `@leyyo/record`:
 * `ChunkedRecords.create().configure({ store: 'main' }).attach()` adds it to `chunkStores` as
 * `main`, the store every `ChunkedUploader` names by default.
 */
export class ChunkedRecords {
  private _options: ChunkedRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the chunk store of a name (`main` by default). */
  static create(name = 'main'): ChunkedRecords {
    return new ChunkedRecords(name);
  }

  /**
   * Names the record store and the settings of the collections.
   * @throws {DeveloperError} `leyyo.file.chunked.records.configured` when called twice.
   */
  configure(options: ChunkedRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.records.configured',
        `The chunk store "${this._name}" is configured`,
        { name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Builds the store and adds it to `chunkStores` under the name; the uploader that names it opens
   * it.
   * @throws {DeveloperError} `leyyo.file.chunked.records.not-configured` without `configure`, and
   * the errors of `chunkStores.attach`.
   */
  attach(): RecordsChunkStore {
    if (this._options === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.records.not-configured',
        `The chunk store "${this._name}" names no record store`,
        {
          name: this._name,
          fix: `ChunkedRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const store = recordsChunkStore(this._options);
    chunkStores.attach(this._name, store);
    return store;
  }
}
