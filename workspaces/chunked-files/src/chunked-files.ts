import { DeveloperError } from '@leyyo/core';
import { chunkStores } from '@leyyo/file-chunked';
import { filesChunkStore } from './files-chunk-store.ts';
import type { FilesChunkStore, FilesChunkStoreOptions } from './types.ts';

/** The settings of the chunk store on the file system. */
export type ChunkedFilesOptions = FilesChunkStoreOptions;

/**
 * The setup of the chunk store on the file system, for a service without a database:
 * `ChunkedFiles.create().configure({ folder: '/data/uploads' }).attach()` adds it to
 * `chunkStores` as `main`, the store every `ChunkedUploader` names by default. Pods share it only
 * on a shared volume.
 */
export class ChunkedFiles {
  private _options: ChunkedFilesOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the chunk store of a name (`main` by default). */
  static create(name = 'main'): ChunkedFiles {
    return new ChunkedFiles(name);
  }

  /**
   * Names the folder; `configure({})` takes `<FILE_CHUNKED_FILES_FOLDER>/<name>`.
   * @throws {DeveloperError} `leyyo.file.chunked.files.configured` when called twice.
   */
  configure(options: ChunkedFilesOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.files.configured',
        `The chunk store "${this._name}" is configured`,
        { name: this._name, fix: 'Call configure once per setup.' },
      );
    }
    this._options = { ...options };
    return this;
  }

  /**
   * Builds the store and adds it to `chunkStores` under the name; the uploader that names it opens
   * it (the folder is resolved and made then).
   * @throws {DeveloperError} `leyyo.file.chunked.files.not-configured` without `configure`, and
   * the errors of `chunkStores.attach`.
   */
  attach(): FilesChunkStore {
    if (this._options === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.files.not-configured',
        `The chunk store "${this._name}" names no folder`,
        {
          name: this._name,
          fix: `ChunkedFiles.create('${this._name}').configure({ folder: '/data/uploads' }).attach(), or configure({}) with FILE_CHUNKED_FILES_FOLDER.`,
        },
      );
    }
    const store = filesChunkStore(this._name, this._options);
    chunkStores.attach(this._name, store);
    return store;
  }
}
