import {
  type AttachWatch,
  createAttachWatch,
  DeveloperError,
  logger,
  testResets,
} from '@leyyo/core';
import type { FileHook, FileHookSetup } from './file-hook.ts';
import { FQN } from './leyyo/namespace.ts';

/** The default name of a file hook (`FILE_HOOK_DEFAULT_NAME`). */
const DEFAULT_NAME = 'main';

/**
 * The key under which the pool is kept on `globalThis`, so a package that must not depend on
 * `@leyyo/file` (`@leyyo/entity`) finds the hooks when the application has them.
 */
export const FILE_HOOKS_KEY = '@leyyo/file/hooks';

const log = logger.named(FQN.of('FileHooks'));

/** The file hooks of the process, by name. */
export interface FileHookPool {
  /**
   * The hook of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.file.hook.not-found` when there is none.
   */
  get(name?: string): FileHook;
  /** The hook of the name, or `undefined`. */
  find(name?: string): FileHook | undefined;
  /**
   * The hook of the name, ready to be called: like `get`, and when the hook was attached after the
   * start and still opens, once it is open. `get` followed by a call in the same turn as such an
   * attach reaches a hook that has not opened yet.
   * @throws {DeveloperError} `leyyo.file.hook.not-found` when there is none.
   * @throws {unknown} what the open threw, for who waited for it.
   */
  opened(name?: string): Promise<FileHook>;
  /** Every hook, in the order they were attached. */
  list(): FileHook[];
  /**
   * Attaches the setups left without `.attach()`, in the order they were made, then opens every
   * hook; done by the lifecycle (`FileHookHost`), by a test itself. From here until `stop`, a hook
   * attached later is opened as it is attached (record-39).
   */
  start(): Promise<void>;
  /**
   * Waits for the hooks attached since `start` (inside a hook of the lifecycle that runs after the
   * host's), whose open began as they were attached; `FileHookHost` calls it once every ready hook
   * ran, so a hook that cannot open stops the start there, as in `start`. A hook attached after it
   * (while the application runs) is opened at once too; its failure is logged as an error and
   * never thrown into the caller of `attach()`.
   * @throws {unknown} what the open of such a hook threw.
   */
  startLate(): Promise<void>;
  /**
   * Closes every hook, after the opens still running ended; a failed close is thrown after the
   * others closed. A hook attached from here on waits for the next start.
   */
  stop(): Promise<void>;
  /** Only for tests: forgets every hook and setup, without closing them. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: FileHookPoolLeyyo;
}

/**
 * The members of `FileHookPool` only leyyo packages use.
 * @internal
 */
interface FileHookPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: FileHookSetup): void;
  /** Adds an attached hook. */
  add(hook: FileHook): void;
}

class FileHookPoolImpl implements FileHookPool {
  private readonly _hooks = new Map<string, FileHook>();
  private readonly _setups: FileHookSetup[] = [];
  private _view: FileHookPoolLeyyo | undefined;
  /** Between `start` and `stop`: a hook attached meanwhile is opened as it is attached. */
  private _isOpening = false;
  /** The opens of the hooks attached since `start` (`createAttachWatch` of `@leyyo/core`). */
  private readonly _watch: AttachWatch<FileHook> = createAttachWatch<FileHook>();
  /** The opens that still run, of the hooks attached since `start`. */
  private readonly _running = new Map<FileHook, Promise<void>>();

  get $leyyo(): FileHookPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._setups.push(setup);
      },
      add: (hook) => {
        this._add(hook);
      },
    };
    return this._view;
  }

  get(name: string = DEFAULT_NAME): FileHook {
    const found = this._hooks.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.file.hook.not-found', `No file hook is named "${name}"`, {
        name,
        hint: 'A file hook is the port to the file service; the application attaches the one its SDK gives.',
        fix: `AcmeFileHook.create(${name === DEFAULT_NAME ? '' : `'${name}'`}).attach() in the application, with the SDK of the file service.`,
      });
    }
    return found;
  }

  find(name: string = DEFAULT_NAME): FileHook | undefined {
    return this._hooks.get(name);
  }

  async opened(name?: string): Promise<FileHook> {
    const hook = this.get(name);
    await this._running.get(hook);
    return hook;
  }

  list(): FileHook[] {
    return [...this._hooks.values()];
  }

  async start(): Promise<void> {
    for (const setup of this._setups.filter((s) => !s.isAttached)) {
      setup.attach();
    }
    // The list of this start: what is attached from here on opens by itself (`_openLate`).
    const hooks = [...this._hooks.values()];
    this._watch.begin();
    this._isOpening = true;
    for (const hook of hooks) {
      await hook.open();
    }
  }

  async startLate(): Promise<void> {
    await this._watch.settle();
  }

  async stop(): Promise<void> {
    this._isOpening = false;
    // An open still running ends first, so no hook is closed in the middle of its open.
    await this._watch.pending();
    this._watch.unwatch();
    const failures: unknown[] = [];
    for (const hook of this._hooks.values()) {
      try {
        await hook.close();
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length > 0) {
      throw failures[0];
    }
  }

  $testReset(): void {
    this._hooks.clear();
    this._setups.length = 0;
    this._isOpening = false;
    this._running.clear();
    this._watch.$testReset();
  }

  /**
   * Opens a hook attached after `start`. `startLate` waits for it during the start; after it a
   * failure is logged as an error, never thrown into the caller of `attach()`.
   */
  private _openLate(hook: FileHook): void {
    // Begun before `attach()` returns; what `open` throws at once rejects it like a failed open.
    const opening = (async (): Promise<void> => hook.open())();
    this._running.set(hook, opening);
    const ended = (): void => {
      this._running.delete(hook);
    };
    opening.then(ended, ended);
    this._watch.late(opening, (e) => {
      log.error('a file hook attached after the start failed to open', e, { hook: hook.name });
    });
  }

  private _add(hook: FileHook): void {
    if (this._hooks.has(hook.name)) {
      throw new DeveloperError(
        'leyyo.file.hook.name-taken',
        `A file hook is named "${hook.name}" already`,
        {
          name: hook.name,
          hint: 'Names are unique among the file hooks; create() without a name is main.',
          fix: "Give the second one a name of its own: AcmeFileHook.create('images').",
        },
      );
    }
    this._hooks.set(hook.name, hook);
    if (this._isOpening) {
      this._openLate(hook);
    }
  }
}

/** The file hooks of the process. */
export const fileHooks: FileHookPool = new FileHookPoolImpl();

// Found by packages that never import this one (`@leyyo/entity`).
(globalThis as Record<symbol, unknown>)[Symbol.for(FILE_HOOKS_KEY)] = fileHooks;

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.file.hooks', () => {
  fileHooks.$testReset();
});
