import { DeveloperError, testResets } from '@leyyo/core';
import type { FileHook, FileHookSetup } from './file-hook.ts';

/** The default name of a file hook (`FILE_HOOK_DEFAULT_NAME`). */
const DEFAULT_NAME = 'main';

/**
 * The key under which the pool is kept on `globalThis`, so a package that must not depend on
 * `@leyyo/file` (`@leyyo/entity`) finds the hooks when the application has them.
 */
export const FILE_HOOKS_KEY = '@leyyo/file/hooks';

/** The file hooks of the process, by name. */
export interface FileHookPool {
  /**
   * The hook of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.file.hook.not-found` when there is none.
   */
  get(name?: string): FileHook;
  /** The hook of the name, or `undefined`. */
  find(name?: string): FileHook | undefined;
  /** Every hook, in the order they were attached. */
  list(): FileHook[];
  /**
   * Attaches the setups left without `.attach()`, in the order they were made, then opens every
   * hook; done by the lifecycle (`FileHookHost`), by a test itself.
   */
  start(): Promise<void>;
  /** Closes every hook; a failed close is thrown after the others closed. */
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

  list(): FileHook[] {
    return [...this._hooks.values()];
  }

  async start(): Promise<void> {
    for (const setup of this._setups.filter((s) => !s.isAttached)) {
      setup.attach();
    }
    for (const hook of this._hooks.values()) {
      await hook.open();
    }
  }

  async stop(): Promise<void> {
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
