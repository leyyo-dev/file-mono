import { config, deployment, DeveloperError, developerWarnings, testResets } from '@leyyo/core';
import { ChunkedMemoryConfig } from './config/chunked-memory.config.ts';
import type { ChunkStore } from './store.ts';
import { memoryChunkStore } from './testing/memory.ts';

/** The name of the chunk store `chunkStores.get()` answers, and an uploader names, by default. */
export const CHUNK_STORE_DEFAULT_NAME = 'main';

/** How a chunk store is attached: the exception of a memory store. */
export interface ChunkStoreAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason: its uploads live
   * in one process. `FILE_CHUNKED_MEMORY_REASON` does the same for every memory store.
   */
  readonly memory?: { readonly reason: string };
}

/** The chunk stores of the process, by name. */
export interface ChunkStores {
  /**
   * The store of a name (`main` by default). Without an attached `main`, a memory one is made for
   * it (`attachMemory`); the uploader that opens on it, or first uses it, checks it.
   * @throws {DeveloperError} `leyyo.file.chunked.store-unknown` for another name never attached.
   */
  get(name?: string): ChunkStore;
  /** The store of a name, or `undefined`; makes none. */
  find(name?: string): ChunkStore | undefined;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /**
   * Adds a store by name; the setups of the store packages call it
   * (`ChunkedRecords.create(name).configure({ store }).attach()` of
   * `@leyyo/file-chunked-records`). Uploaders name it (`.store(name)`, `main` by default). Only
   * the application attaches.
   * @throws {DeveloperError} `leyyo.file.chunked.store-name-taken` for a name attached before;
   * `leyyo.file.chunked.invalid-name` for a name that is not kebab-case.
   */
  attach(name: string, store: ChunkStore, options?: ChunkStoreAttachOptions): ChunkStore;
  /**
   * Adds a memory store of one process: a developer warning in `development` and `test`,
   * elsewhere refused when an uploader opens on it or first uses it unless a reason is given (`memory: { reason }`,
   * `FILE_CHUNKED_MEMORY_REASON`).
   * @throws {DeveloperError} The errors of `attach`.
   */
  attachMemory(name?: string, options?: ChunkStoreAttachOptions): ChunkStore;
  /**
   * Checks a memory store against the environment, once: an uploader calls it when it opens and
   * whenever it reaches for its store, so an uploader that never opens is checked at its first use.
   * A store that is not in memory passes, as does one checked before; before the config stage the
   * variable cannot be read, so the check waits for the next call.
   * @throws {DeveloperError} `leyyo.file.chunked.memory-refused` outside `development` and `test`
   * without a reason.
   */
  checkMemory(name: string): void;
  /** Only for tests: forgets the stores. */
  $testReset(): void;
}

/** An attached store and how it came. */
interface Attached {
  readonly store: ChunkStore;
  readonly options: ChunkStoreAttachOptions;
  readonly isMemory: boolean;
  /** Whether a memory store passed the check against the environment: checked, and logged, once. */
  isChecked: boolean;
}

/** A kebab-case name. */
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

class ChunkStoresImpl implements ChunkStores {
  private readonly _stores = new Map<string, Attached>();

  get names(): readonly string[] {
    return [...this._stores.keys()];
  }

  get(name = CHUNK_STORE_DEFAULT_NAME): ChunkStore {
    const found = this._stores.get(name);
    if (found !== undefined) {
      return found.store;
    }
    if (name !== CHUNK_STORE_DEFAULT_NAME) {
      throw new DeveloperError(
        'leyyo.file.chunked.store-unknown',
        `No chunk store is named "${name}"`,
        {
          name,
          known: this.names,
          fix: `Attach it at start, e.g. ChunkedRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/file-chunked-records.`,
        },
      );
    }
    return this.attachMemory(name);
  }

  find(name = CHUNK_STORE_DEFAULT_NAME): ChunkStore | undefined {
    return this._stores.get(name)?.store;
  }

  attach(name: string, store: ChunkStore, options: ChunkStoreAttachOptions = {}): ChunkStore {
    return this._add(name, { store, options, isMemory: false, isChecked: false });
  }

  attachMemory(name = CHUNK_STORE_DEFAULT_NAME, options: ChunkStoreAttachOptions = {}): ChunkStore {
    return this._add(name, {
      store: memoryChunkStore(),
      options,
      isMemory: true,
      isChecked: false,
    });
  }

  checkMemory(name: string): void {
    const attached = this._stores.get(name);
    if (attached?.isMemory !== true || attached.isChecked) {
      return;
    }
    const environment = deployment.environment;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn(
        'leyyo.file.chunked.memory',
        `The chunk store "${name}" keeps its uploads in memory`,
        {
          name,
          hint: 'A memory store keeps the uploads of one process: a chunk that reaches another pod is a 404 and a restart loses every upload; outside development and test it needs a reason.',
          fix: `Attach a store: ChunkedRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/file-chunked-records.`,
        },
      );
      attached.isChecked = true;
      return;
    }
    if (!config.isLoaded) {
      // A use before the config stage: the variable cannot be read yet, so the check waits for the
      // uploader's open or for its first use of the store after it.
      return;
    }
    // The option first, the variable second; an empty text of one never hides the other.
    const reason = [attached.options.memory?.reason, config.get(ChunkedMemoryConfig).reason].find(
      (i) => typeof i === 'string' && i.trim() !== '',
    );
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.memory-refused',
        `The chunk store "${name}" would keep its uploads in memory in ${environment}`,
        {
          name,
          environment,
          hint: 'A memory store keeps the uploads of one process: the pods do not share them and a restart loses them, so it runs outside development and test only with a stated reason.',
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\nFILE_CHUNKED_MEMORY_REASON='one pod'\n(or chunkStores.attachMemory('${name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: ChunkedRecords.create('${name}').configure({ store: 'main' }).attach().`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.file.chunked.memory.exception',
      `The chunk store "${name}" keeps its uploads in memory in ${environment}`,
      {
        name,
        environment,
        reason,
        hint: 'The reason is taken as given and cannot be checked. A memory store keeps the uploads of one process: the pods do not share them and a restart loses them.',
      },
    );
    attached.isChecked = true;
  }

  $testReset(): void {
    this._stores.clear();
  }

  private _add(name: string, attached: Attached): ChunkStore {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.file.chunked.invalid-name',
        `A chunk store is named in kebab-case, not "${name}"`,
        { name, fix: "chunkStores.attach('avatars', store)" },
      );
    }
    if (this._stores.has(name)) {
      throw new DeveloperError(
        'leyyo.file.chunked.store-name-taken',
        `A chunk store is named "${name}" already`,
        {
          name,
          store: attached.store.name,
          fix: 'Attach each chunk store once, with a name of its own.',
        },
      );
    }
    this._stores.set(name, attached);
    return attached.store;
  }
}

/** The chunk stores of the process: `chunkStores.get('main')`. */
export const chunkStores: ChunkStores = new ChunkStoresImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.file.chunked.chunkStores', () => {
  chunkStores.$testReset();
});
