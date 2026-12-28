import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AttachWatch,
  createAttachWatch,
  attachGuard,
  backgroundWork,
  container,
  DeveloperError,
  logger,
  Token,
  type StopWork,
} from '@leyyo/core';
import type { BucketBase, BucketPool } from '@leyyo/bucket';
import type { FileHook, FileHookPool } from '@leyyo/file';
import { uploadFiles } from '@leyyo/server';
import { chunkStores, CHUNK_STORE_DEFAULT_NAME } from './chunk-stores.ts';
import { partCutter } from './part-cutter.ts';
import type { ChunkStore } from './store.ts';
import {
  uploadEvents,
  type ChunkedUploadEvents,
  type ChunkedUploadListener,
} from './upload-events.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('ChunkedUploader'));

/** The package of the pool, for the attach checks. */
const OWNER = '@leyyo/file-chunked';

/** The default name of an uploader. */
export const CHUNKED_UPLOADER_DEFAULT_NAME = 'main';

/** A bucket of `@leyyo/bucket`, given by its name in `buckets`, a DI token or the object (`prv.6.3`). */
export type BucketRef = string | Token<BucketBase> | BucketBase;

/**
 * A file hook of `@leyyo/file`, given by its name in `fileHooks`, a DI token or the object
 * (`prv.6.3`).
 */
export type FileHookRef = string | Token<FileHook> | FileHook;

/** The settings of an uploader; every one has a default. */
export interface ChunkedUploaderOptions {
  /**
   * How long an upload lives after its last chunk (or its creation) before it and its chunks are
   * removed: 24 hours by default. Every chunk moves it on.
   */
  readonly expiresInMs?: number;
  /** How long a finished upload is remembered to answer a repeat of its last chunk: 1 hour. */
  readonly doneKeepMs?: number;
  /** How many uploads one caller may run at once: 10 by default (429 past it). */
  readonly maxActivePerCaller?: number;
  /** How often the expired uploads are removed: every minute by default; `0` only at the start. */
  readonly sweepIntervalMs?: number;
  /**
   * How long one call holds a completion before another may take it (a pod that died while
   * putting the file together), and the longest stall of putting the file together (no chunk read,
   * no part written, no answer of the storage): 10 minutes by default.
   */
  readonly completionLeaseMs?: number;
  /** The folder of the temp files of `as: 'path'`; `<os.tmpdir()>/leyyo-chunked` by default. */
  readonly tempDir?: string;
}

/** The settings of an uploader with their defaults. */
export type ChunkedUploaderSettings = Required<ChunkedUploaderOptions>;

const DEFAULTS: ChunkedUploaderSettings = {
  expiresInMs: 86_400_000,
  doneKeepMs: 3_600_000,
  maxActivePerCaller: 10,
  sweepIntervalMs: 60_000,
  completionLeaseMs: 600_000,
  tempDir: join(tmpdir(), 'leyyo-chunked'),
};

/** The calls of a store that a fenced completion needs; `open` refuses a store without one. */
const FENCED_CALLS = [
  'settleCompletion',
  'renewClaim',
  'markAssembled',
  'removeInactive',
  'appendPart',
] as const;

/** The most uploads one sweep removes before it looks again. */
const SWEEP_BATCH = 100;

/** A kebab-case name. */
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * What a setup gives the uploader it builds.
 * @internal
 */
interface UploaderParts {
  readonly name: string;
  readonly storeName: string;
  readonly target: BucketRef | undefined;
  readonly hook: FileHookRef | undefined;
  readonly settings: ChunkedUploaderSettings;
}

/**
 * Where the chunked uploads of a name live: their store (sessions and chunks, shared by every pod),
 * named in `chunkStores`, and, when it has one, the bucket the finished files go to. Created by the
 * application with `ChunkedUploader.create(name?).store(storeName?).target(...).attach()`; the
 * routes of `@ChunkedUpload` name it (`uploader`, `main` by default).
 */
export class ChunkedUploader {
  /** The name of the uploader in `chunkedUploaders`. */
  readonly name: string;
  /** The name of its store in `chunkStores` (`main` by default). */
  readonly storeName: string;
  /** The settings with their defaults. */
  readonly settings: ChunkedUploaderSettings;
  private readonly _targetRef: BucketRef | undefined;
  private _target: BucketBase | undefined;
  private readonly _hookRef: FileHookRef | undefined;
  private _hook: FileHook | undefined;
  private _stopSweeps: StopWork | undefined;
  private _isOpen = false;
  /** The open that runs, shared by everyone who asks for it meanwhile. */
  private _opening: Promise<void> | undefined;

  /** @internal */
  protected constructor(parts: UploaderParts) {
    this.name = parts.name;
    this.storeName = parts.storeName;
    this.settings = parts.settings;
    this._targetRef = parts.target;
    this._hookRef = parts.hook;
  }

  /** The setup of an uploader, `main` when no name is given. */
  static create(name: string = CHUNKED_UPLOADER_DEFAULT_NAME): ChunkedUploaderSetup {
    return new ChunkedUploaderSetup(name, (parts) => new ChunkedUploader(parts));
  }

  /**
   * Where the sessions and the chunks live: the store of `storeName` in `chunkStores`, a memory
   * `main` made when none is attached. A memory store is checked against the environment once,
   * when the uploader opens or, where it never opens, when it first reaches for its store here.
   * @throws {DeveloperError} `leyyo.file.chunked.store-unknown` for a name never attached;
   * `leyyo.file.chunked.memory-refused` for a memory store outside `development` and `test`
   * without a reason.
   */
  get store(): ChunkStore {
    const store = chunkStores.get(this.storeName);
    chunkStores.checkMemory(this.storeName);
    return store;
  }

  /** Whether the uploader has a target bucket (`.target(...)`). */
  get hasTarget(): boolean {
    return this._targetRef !== undefined;
  }

  /**
   * The target bucket, resolved when the uploader opened.
   * @throws {DeveloperError} `leyyo.file.chunked.no-target` without one,
   * `leyyo.file.chunked.not-open` before `open()`.
   */
  get target(): BucketBase {
    if (this._targetRef === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.no-target',
        `The chunked uploader "${this.name}" has no target bucket`,
        {
          uploader: this.name,
          hint: 'A route that hands over a key (as: bucket) needs a bucket the finished files go to.',
          fix: `ChunkedUploader.create('${this.name}').target('files').attach(), or as: 'buffer' / 'path' on the route.`,
        },
      );
    }
    if (this._target === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.not-open',
        `The chunked uploader "${this.name}" is used before it opened`,
        {
          uploader: this.name,
          hint: 'The lifecycle opens the uploaders when the application gets ready (ChunkedUploadHost).',
          fix: 'await chunkedUploaders.start() in a test, or let the application start.',
        },
      );
    }
    return this._target;
  }

  /** Whether the uploader hands its files to a file hook (`.hook(...)`). */
  get hasHook(): boolean {
    return this._hookRef !== undefined;
  }

  /**
   * The file hook the finished files are saved through, resolved when the uploader opened: each
   * becomes a `newly` file of the file service, and its `FileLookup` is the answer.
   * @throws {DeveloperError} `leyyo.file.chunked.no-hook` without one,
   * `leyyo.file.chunked.not-open` before `open()`.
   */
  get hook(): FileHook {
    if (this._hookRef === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.no-hook',
        `The chunked uploader "${this.name}" has no file hook`,
        {
          uploader: this.name,
          hint: 'Without a file hook the upload hands over a key, bytes or a temp file, and no FileLookup exists.',
          fix: `ChunkedUploader.create('${this.name}').hook('main').attach(), with a hook the SDK of the file service attached.`,
        },
      );
    }
    if (this._hook === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.not-open',
        `The chunked uploader "${this.name}" is used before it opened`,
        {
          uploader: this.name,
          hint: 'The lifecycle opens the uploaders when the application gets ready (ChunkedUploadHost).',
          fix: 'await chunkedUploaders.start() in a test, or let the application start.',
        },
      );
    }
    return this._hook;
  }

  /**
   * Listens to an event of the uploader's uploads, in this process only; returns what removes the
   * listener. `created` when an upload session opened, `completed` when its parts were put
   * together and handed over (the key of the stored object, the lookup of the file hook), `expired`
   * once per sweep with the ids it removed (not sent when it removed none), and with the one id
   * when a call finds an expired upload and removes it. Listeners run after
   * the state was stored and are awaited; one that throws is logged and never fails the upload or
   * the sweep. Every pod sends the events of the calls and the sweeps it ran itself.
   */
  on<E extends keyof ChunkedUploadEvents>(
    event: E,
    listener: ChunkedUploadListener<E>,
  ): () => void {
    return uploadEvents.on(this, event, listener);
  }

  /** Whether `open` ran to its end. */
  get isOpen(): boolean {
    return this._isOpen;
  }

  /**
   * Resolves the target bucket, checks a memory store against the environment, opens the store,
   * removes what expired and starts the timer of the sweep. A second call does nothing; one made
   * while an open runs waits for that one. After a failed open the next call opens again.
   * @throws {DeveloperError} `leyyo.file.chunked.store-unknown`,
   * `leyyo.file.chunked.memory-refused`, `leyyo.file.chunked.bucket-not-found`,
   * `leyyo.file.chunked.bucket-wrong-kind`, `leyyo.file.chunked.bucket-missing`,
   * `leyyo.file.chunked.store-completion-unsupported` (a store without a call of the fenced
   * completion), and the errors of the store's `open`.
   */
  async open(): Promise<void> {
    if (this._isOpen) {
      return;
    }
    this._opening ??= this._open().finally(() => {
      this._opening = undefined;
    });
    await this._opening;
  }

  /** The work of `open`. */
  private async _open(): Promise<void> {
    if (this._targetRef !== undefined) {
      this._target = await this._resolveTarget(this._targetRef);
    }
    if (this._hookRef !== undefined) {
      this._hook = await this._resolveHook(this._hookRef);
    }
    // The getter checks a memory store against the environment.
    const store: Partial<ChunkStore> = this.store;
    // The calls of a fenced completion; their answers are checked where they are called
    // (`renewClaim` and `markAssembled` must answer a boolean, never nothing).
    const missing = FENCED_CALLS.filter((call) => typeof store[call] !== 'function');
    if (missing.length > 0) {
      throw new DeveloperError(
        'leyyo.file.chunked.store-completion-unsupported',
        'The chunk store must support fenced completion',
        {
          uploader: this.name,
          store: this.store.name,
          missing,
          fix: 'Upgrade the chunk store or implement atomic settleCompletion, renewClaim, markAssembled, removeInactive and appendPart operations, each answering a boolean (removeInactive the removed record).',
        },
      );
    }
    await this.store.open();
    // The temp files a crashed process of this pod left (`uploadFiles.sweep`, once per folder).
    await uploadFiles.sweep(this.settings.tempDir);
    await this.sweep();
    const every = this.settings.sweepIntervalMs;
    if (every > 0) {
      this._stopSweeps = backgroundWork.every(
        'leyyo.file.chunked.ChunkedUploader.sweep',
        every,
        () =>
          this.sweep().catch((e: unknown) => {
            log.warn('sweep failed', { uploader: this.name, error: e });
          }),
        // The stop waits for a sweep still removing uploads before the store closes.
        { isPending: true },
      );
    }
    this._isOpen = true;
  }

  /** Stops the loop of the sweep, after an open that still runs ended, so none starts later. */
  async close(): Promise<void> {
    if (this._opening !== undefined) {
      await this._opening.catch(() => undefined);
    }
    this._stopSweeps?.();
    this._stopSweeps = undefined;
    this._isOpen = false;
  }

  /**
   * The time of the uploads in milliseconds since the epoch: the store's clock when it has one
   * (`ChunkStore.now`), else the process clock. Expiries, claims and the sweep read it.
   */
  async now(): Promise<number> {
    return this.store.now === undefined ? Date.now() : this.store.now();
  }

  /**
   * Removes the uploads that expired before `nowMs` (now by default, `now()`), with their chunks
   * and any open native multipart upload, then what the store purges by itself
   * (`ChunkStore.purge`); gives how many expired uploads it removed. The timer runs it; a test
   * calls it with a time.
   */
  async sweep(nowMs?: number): Promise<number> {
    const at = nowMs ?? (await this.now());
    const removed: string[] = [];
    for (;;) {
      const ids = await this.store.expired(at, SWEEP_BATCH);
      const before = removed.length;
      for (const id of ids) {
        const record = await this.store.removeInactive(id, at, true);
        if (record !== undefined) {
          await partCutter.discard(this, record);
          removed.push(id);
        }
      }
      if (ids.length < SWEEP_BATCH || removed.length === before) {
        break;
      }
    }
    await this.store.purge?.();
    if (removed.length > 0) {
      log.info('expired uploads removed', { uploader: this.name, removed: removed.length });
      await uploadEvents.emit(this, 'expired', { uploader: this.name, ids: removed });
    }
    return removed.length;
  }

  /** The file hook of the reference (`prv.6.3`), from `@leyyo/file`, an optional peer. */
  private async _resolveHook(ref: FileHookRef): Promise<FileHook> {
    let loaded: { readonly fileHooks: FileHookPool; readonly FileHook: typeof FileHook };
    try {
      loaded = await import('@leyyo/file');
    } catch (e) {
      throw DeveloperError.from(
        e,
        `The chunked uploader "${this.name}" has a file hook, but @leyyo/file is not installed`,
        {
          $code: 'leyyo.file.chunked.file-missing',
          uploader: this.name,
          hint: 'A file hook is a port of @leyyo/file, an optional peer of @leyyo/file-chunked.',
          fix: 'npm i @leyyo/file and the SDK of the file service, or leave .hook(...) out.',
        },
      );
    }
    if (typeof ref === 'string') {
      const found = loaded.fileHooks.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.file.chunked.hook-not-found',
          `No file hook is named "${ref}"; attach it before the application starts`,
          {
            uploader: this.name,
            name: ref,
            hint: 'A name is looked up in the pool of file hooks (fileHooks) when the uploader opens.',
            fix: `Attach the hook of the file service under the name "${ref}" (AcmeFileHook.create('${ref}').attach()), or pass the hook itself.`,
          },
        );
      }
      // One attached a line earlier may still open.
      return loaded.fileHooks.opened(ref);
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!(value instanceof loaded.FileHook)) {
      throw new DeveloperError(
        'leyyo.file.chunked.hook-wrong-kind',
        'The hook of a chunked uploader is a file hook',
        {
          uploader: this.name,
          given: typeof value,
          hint: '.hook(...) takes a file hook of @leyyo/file: its name in fileHooks, its token or the object.',
          fix: ".hook('main'), or the hook .attach() returned.",
        },
      );
    }
    return value;
  }

  /** The bucket of the reference (`prv.6.3`), from `@leyyo/bucket`, an optional peer. */
  private async _resolveTarget(ref: BucketRef): Promise<BucketBase> {
    let loaded: { readonly buckets: BucketPool; readonly BucketBase: typeof BucketBase };
    try {
      loaded = await import('@leyyo/bucket');
    } catch (e) {
      throw DeveloperError.from(
        e,
        `The chunked uploader "${this.name}" has a target bucket, but @leyyo/bucket is not installed`,
        {
          $code: 'leyyo.file.chunked.bucket-missing',
          uploader: this.name,
          hint: 'A target bucket is a connection of @leyyo/bucket, an optional peer of @leyyo/file-chunked.',
          fix: 'npm i @leyyo/bucket and a driver (@leyyo/bucket-s3, @leyyo/bucket-fs, ...), or leave .target(...) out.',
        },
      );
    }
    if (typeof ref === 'string') {
      const found = loaded.buckets.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.file.chunked.bucket-not-found',
          `No bucket is named "${ref}"; attach it before the application starts`,
          {
            uploader: this.name,
            name: ref,
            hint: 'A name is looked up in the pool of buckets (buckets) when the uploader opens.',
            fix: `Create the bucket with the name "${ref}" (e.g. BucketS3.named('${ref}').configure(...)), or pass the bucket itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!(value instanceof loaded.BucketBase)) {
      throw new DeveloperError(
        'leyyo.file.chunked.bucket-wrong-kind',
        'The target of a chunked uploader is a bucket',
        {
          uploader: this.name,
          given: typeof value,
          hint: '.target(...) takes a bucket of @leyyo/bucket: its name in buckets, its token or the object.',
          fix: ".target('files'), or the bucket .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The setup of a chunked uploader: `.store(name)` (`main` by default), `.target(...)`, `.hook(...)`
 * and `.options(...)`, each once, then `.attach()`.
 */
export class ChunkedUploaderSetup {
  private readonly _name: string;
  private readonly _build: (parts: UploaderParts) => ChunkedUploader;
  private _store: string | undefined;
  private _target: BucketRef | undefined;
  private _hook: FileHookRef | undefined;
  private _options: ChunkedUploaderOptions | undefined;
  private _isAttached = false;

  /** @internal */
  constructor(name: string, build: (parts: UploaderParts) => ChunkedUploader) {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.file.chunked.invalid-name',
        `A chunked uploader is named in kebab-case, not "${name}"`,
        { name, fix: "ChunkedUploader.create('avatars')" },
      );
    }
    attachGuard.check({ kind: 'chunked uploader', name, owner: OWNER, skipCreator: true });
    this._name = name;
    this._build = build;
    chunkedUploaders.$leyyo.track(this);
  }

  /** The name the setup attaches under. */
  get name(): string {
    return this._name;
  }

  /** Whether `attach()` ran. */
  get isAttached(): boolean {
    return this._isAttached;
  }

  /**
   * The name of the store in `chunkStores` the sessions and the chunks live in; `main` when left
   * out. The store is attached on its own: `ChunkedRecords` of `@leyyo/file-chunked-records`, or
   * `chunkStores.attachMemory(name)`.
   */
  store(name: string): this {
    this._once('store', this._store);
    this._store = name;
    return this;
  }

  /**
   * The bucket the finished files go to (`as: 'bucket'` routes): its name in `buckets`, its token
   * or the object. S3 and every S3-compatible storage, and every other driver of `@leyyo/bucket`.
   */
  target(bucket: BucketRef): this {
    this._once('target', this._target);
    this._target = bucket;
    return this;
  }

  /**
   * The file hook of `@leyyo/file` the finished files are saved through (its name in `fileHooks`,
   * its token or the object): each becomes a `newly` file of the file service, the handler gets its
   * `FileLookup` (`file.lookup`) and the last answer is that lookup when the handler returns nothing.
   * With a target bucket the bytes go there first and the hook is told where (`location`).
   */
  hook(hook: FileHookRef): this {
    this._once('hook', this._hook);
    this._hook = hook;
    return this;
  }

  /** The settings: expiry, the limit per caller, the sweep, the temp folder. */
  options(options: ChunkedUploaderOptions): this {
    this._once('options', this._options);
    this._options = options;
    return this;
  }

  /**
   * Builds the uploader and adds it to `chunkedUploaders`.
   * @throws {DeveloperError} `leyyo.file.chunked.attached`, `leyyo.file.chunked.name-taken`,
   * `leyyo.file.chunked.invalid-option`.
   */
  attach(): ChunkedUploader {
    if (this._isAttached) {
      throw new DeveloperError(
        'leyyo.file.chunked.attached',
        `The chunked uploader "${this._name}" is attached already`,
        { name: this._name, fix: 'Call .attach() once per setup.' },
      );
    }
    const settings = { ...DEFAULTS, ...definedOf(this._options ?? {}) };
    for (const key of [
      'expiresInMs',
      'doneKeepMs',
      'maxActivePerCaller',
      'completionLeaseMs',
    ] as const) {
      checkCount(this._name, key, settings[key], 1);
    }
    checkCount(this._name, 'sweepIntervalMs', settings.sweepIntervalMs, 0);
    const uploader = this._build({
      name: this._name,
      storeName: this._store ?? CHUNK_STORE_DEFAULT_NAME,
      target: this._target,
      hook: this._hook,
      settings,
    });
    chunkedUploaders.$leyyo.add(uploader);
    this._isAttached = true;
    return uploader;
  }

  /** Refuses a second call of a setup method. */
  private _once(method: string, value: unknown): void {
    if (this._isAttached) {
      throw new DeveloperError(
        'leyyo.file.chunked.attached',
        `.${method}(...) of the chunked uploader "${this._name}" after it was attached`,
        { name: this._name, method },
      );
    }
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.setup-repeated',
        `.${method}(...) of the chunked uploader "${this._name}" is called twice`,
        {
          name: this._name,
          method,
          hint: 'Every setup method is called once; its options are never merged.',
          fix: `Call .${method}(...) once, with everything it takes.`,
        },
      );
    }
  }
}

/** The fields of an object that are not `undefined`. */
function definedOf<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** A whole number of at least `min`. */
function checkCount(name: string, option: string, value: unknown, min: number): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new DeveloperError(
      'leyyo.file.chunked.invalid-option',
      `The option ${option} of the chunked uploader "${name}" is a whole number of at least ${String(min)}`,
      { name, option, fix: `.options({ ${option}: ${String(Math.max(min, 1))} })` },
    );
  }
}

/** The chunked uploaders of the process, by name. */
export interface ChunkedUploaderPool {
  /**
   * The uploader of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.file.chunked.not-found` when there is none.
   */
  get(name?: string): ChunkedUploader;
  /** The uploader of the name, or `undefined`. */
  find(name?: string): ChunkedUploader | undefined;
  /** Every uploader, in the order they were attached. */
  list(): ChunkedUploader[];
  /**
   * Opens every uploader (its target, its store, the sweep) after checking the setups and the
   * routes; done by the lifecycle (`ChunkedUploadHost`), by a test itself.
   * @throws {DeveloperError} `leyyo.file.chunked.not-attached` for a setup never attached, and the
   * errors of the route checks and of `ChunkedUploader.open`. From here until `stop`, an uploader
   * attached later is opened as it is attached (record-39).
   */
  start(): Promise<void>;
  /**
   * Waits for the uploaders attached since `start` (inside a ready hook that runs after the
   * host's), whose open began as they were attached; `ChunkedUploadHost` calls it once every ready
   * hook ran, so an uploader that cannot open (its store, its target, a refused memory store) stops
   * the start there, as in `start`. An uploader attached after it (while the application runs) is
   * opened at once too; its failure is logged as an error and never thrown into the caller of
   * `attach()`. A call of its routes waits for the open and fails with its error; the call after it
   * opens again. The routes of a class loaded since `start` are checked here too; one loaded
   * later (a `@Lazy()` controller) is checked at its first call.
   * @throws {unknown} what the open of such an uploader threw, and the errors of the route checks.
   */
  startLate(): Promise<void>;
  /** Stops the sweeps, after the opens still running ended. */
  stop(): Promise<void>;
  /**
   * Only for tests: forgets every uploader, setup and route check (of `@ChunkedUpload`), after
   * stopping their sweeps, and the chunk stores (`chunkStores`).
   */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: ChunkedUploaderPoolLeyyo;
}

/**
 * The members of `ChunkedUploaderPool` only leyyo packages use.
 * @internal
 */
interface ChunkedUploaderPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: ChunkedUploaderSetup): void;
  /** Adds an attached uploader. */
  add(uploader: ChunkedUploader): void;
  /** Adds a check that runs at `start`, after the setups (the routes of `@ChunkedUpload`). */
  onStart(check: () => void): void;
  /** Runs a check of `onStart` unless it passed: a route of a class loaded after the start. */
  checkOnce(check: () => void): void;
  /**
   * What a call of a route waits for: the open of an uploader attached after `start`, begun again
   * when it failed; `undefined` for an open one, and for one no start opened.
   */
  opening(uploader: ChunkedUploader): Promise<void> | undefined;
}

class ChunkedUploaderPoolImpl implements ChunkedUploaderPool {
  private readonly _uploaders = new Map<string, ChunkedUploader>();
  private readonly _setups: ChunkedUploaderSetup[] = [];
  private readonly _checks: (() => void)[] = [];
  /** The checks that passed. */
  private readonly _passed = new Set<() => void>();
  /** The uploaders attached after `start` whose open has not succeeded yet. */
  private readonly _late = new Set<ChunkedUploader>();
  private _view: ChunkedUploaderPoolLeyyo | undefined;
  /** Between `start` and `stop`: an uploader attached meanwhile is opened as it is attached. */
  private _isOpening = false;
  /** The opens of the uploaders attached since `start` (`createAttachWatch` of `@leyyo/core`). */
  private readonly _watch: AttachWatch<ChunkedUploader> = createAttachWatch<ChunkedUploader>();

  get $leyyo(): ChunkedUploaderPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._setups.push(setup);
      },
      add: (uploader) => {
        this._add(uploader);
      },
      onStart: (check) => {
        this._checks.push(check);
      },
      checkOnce: (check) => {
        this._checkOnce(check);
      },
      opening: (uploader) => (this._late.has(uploader) ? this._open(uploader) : undefined),
    };
    return this._view;
  }

  get(name: string = CHUNKED_UPLOADER_DEFAULT_NAME): ChunkedUploader {
    const found = this._uploaders.get(name);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.not-found',
        `No chunked uploader is named "${name}"`,
        {
          name,
          hint: 'A route of @ChunkedUpload names its uploader (main by default); the application attaches it.',
          fix: `ChunkedUploader.create('${name}').attach(), with its store attached: ChunkedRecords.create().configure({ store: 'main' }).attach() of @leyyo/file-chunked-records.`,
        },
      );
    }
    return found;
  }

  find(name: string = CHUNKED_UPLOADER_DEFAULT_NAME): ChunkedUploader | undefined {
    return this._uploaders.get(name);
  }

  list(): ChunkedUploader[] {
    return [...this._uploaders.values()];
  }

  async start(): Promise<void> {
    const left = this._setups.filter((i) => !i.isAttached);
    if (left.length > 0) {
      throw new DeveloperError(
        'leyyo.file.chunked.not-attached',
        `The chunked uploader "${left.map((i) => i.name).join('", "')}" was set up but never attached`,
        {
          names: left.map((i) => i.name),
          hint: 'A setup does nothing until .attach() builds it.',
          fix: 'End the setup with .attach().',
        },
      );
    }
    this._passed.clear();
    this._checks.forEach((check) => {
      this._checkOnce(check);
    });
    // The list of this start: what is attached from here on opens by itself (`_openLate`).
    const uploaders = [...this._uploaders.values()];
    this._watch.begin();
    this._isOpening = true;
    for (const uploader of uploaders) {
      await uploader.open();
    }
  }

  async startLate(): Promise<void> {
    await this._watch.settle();
    // The routes of the classes loaded since `start`.
    this._checks.forEach((check) => {
      this._checkOnce(check);
    });
  }

  async stop(): Promise<void> {
    // An uploader attached from here on waits for the next start.
    this._isOpening = false;
    this._late.clear();
    // An open still running ends first, so no sweep starts after the stop.
    await this._watch.pending();
    this._watch.unwatch();
    for (const uploader of this._uploaders.values()) {
      await uploader.close();
    }
  }

  $testReset(): void {
    for (const uploader of this._uploaders.values()) {
      void uploader.close();
    }
    this._uploaders.clear();
    this._setups.length = 0;
    this._checks.length = 0;
    this._passed.clear();
    this._late.clear();
    this._isOpening = false;
    this._watch.$testReset();
    chunkStores.$testReset();
  }

  /**
   * Opens an uploader attached after `start`: its target and hook, its store (a memory one checked
   * against the environment), the first sweep and the sweep's timer. `startLate` waits for it
   * during the start; after it a failure is logged as an error, never thrown into the caller of
   * `attach()`.
   */
  private _openLate(uploader: ChunkedUploader): void {
    // Begun before `attach()` returns; a call of its routes waits for it (`$leyyo.opening`).
    this._late.add(uploader);
    this._watch.late(this._open(uploader), (e) => {
      log.error('a chunked uploader attached after the start failed to open', e, {
        uploader: uploader.name,
        store: uploader.storeName,
      });
    });
  }

  /** Opens a late uploader; once it is open no call waits any more. */
  private async _open(uploader: ChunkedUploader): Promise<void> {
    await uploader.open();
    this._late.delete(uploader);
  }

  private _checkOnce(check: () => void): void {
    if (!this._passed.has(check)) {
      check();
      this._passed.add(check);
    }
  }

  private _add(uploader: ChunkedUploader): void {
    if (this._uploaders.has(uploader.name)) {
      throw new DeveloperError(
        'leyyo.file.chunked.name-taken',
        `A chunked uploader is named "${uploader.name}" already`,
        {
          name: uploader.name,
          hint: 'Names are unique among the chunked uploaders; create() without a name is main.',
          fix: "Give the second one a name of its own: ChunkedUploader.create('avatars').",
        },
      );
    }
    this._uploaders.set(uploader.name, uploader);
    if (this._isOpening) {
      this._openLate(uploader);
    }
  }
}

/** The chunked uploaders of the process. */
export const chunkedUploaders: ChunkedUploaderPool = new ChunkedUploaderPoolImpl();
