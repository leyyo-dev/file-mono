import type { RecordCollection } from '@leyyo/record';
import type { ChunkStore } from '@leyyo/file-chunked';

/** Options of the store of chunked uploads on records (`ChunkedRecords.configure`). */
export interface RecordsChunkStoreOptions {
  /** The record store the records live in, by name; `main` when left out. */
  readonly store?: string;
  /**
   * How long the offset to the store's clock is used before it is read again, in milliseconds
   * (`clockRefreshMs` of the collections); 10 s by default, `0` reads the store's clock every time.
   */
  readonly clockRefreshMs?: number;
  /**
   * Creates the collections and their indexes at `open` unless they exist (`applySchema`);
   * `false` by default: the schema step `records.file.{store}` of `@leyyo/core` makes them
   * (`leyyo run core.schema`), and in development and test the start does
   * (`schemaSteps.isOnStart`). Pods that open together may all create them; an object another pod
   * made meanwhile counts as made.
   */
  readonly shouldCreateCollections?: boolean;
  /**
   * The largest chunk kept in one record. By default it is what fits the largest record of the
   * record store's database as base64, with room for the other fields.
   */
  readonly maxChunkBytes?: number;
}

/**
 * The store of chunked uploads on the system records of `@leyyo/record`: the collections
 * `file.uploads`, `file.upload_chunks` and `file.upload_parts` (`leyyo_file_uploads`,
 * `leyyo_file_upload_chunks`, `leyyo_file_upload_parts`) on any record store.
 */
export interface RecordsChunkStore extends ChunkStore {
  /** The uploads, one record per upload id; a `done` upload expires by `keptUntilMs`. */
  readonly uploadRecords: RecordCollection;
  /** The chunks, one record per written chunk (`{upload}.{start}.{nonce}`), bytes as base64. */
  readonly chunkRecords: RecordCollection;
  /** The parts kept in the target bucket (native parts), one record per part (`{upload}.{part}`). */
  readonly partRecords: RecordCollection;
  /** What the schema step makes: the three collections and their indexes. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collections and their indexes unless they exist (`ensure()` of the record layer),
   * never on every connect; the step `records.file.{store}` of `leyyo run core.schema` does the
   * same.
   */
  applySchema(): Promise<void>;
  /** The store's clock (`now()` of the record layer). */
  now(): Promise<number>;
  /** Removes the `done` uploads past their keep time (`expire()` of the record layer). */
  purge(): Promise<number>;
}
