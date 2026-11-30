import { attachGuard, DeveloperError } from '@leyyo/core';
import type { FileLookup } from '@leyyo/file-types';
import { fileHooks } from './file-hooks.ts';
import type {
  FileClaim,
  FileContent,
  FileInfo,
  FileRange,
  FileRelease,
  FileReplaceInput,
  FileSaveInput,
} from './types.ts';

/** The package of the pool, for the attach checks. */
const OWNER = '@leyyo/file';

/** The default name of a file hook. */
export const FILE_HOOK_DEFAULT_NAME = 'main';

/** A kebab-case name. */
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * The port to the file service: Leyyo keeps no file records of its own. Where a file lives, who
 * may read it, its links and their visibility, its owners and when a `newly` file nobody claimed
 * expires belong to the service behind the hook; Leyyo only calls it. An SDK of the service
 * extends this class and gives a `create(name?)` that returns a `FileHookSetup`; the application
 * attaches it (`AcmeFileHook.create().configure({ ... }).attach()`), and `fileHooks.get(name)`
 * finds it.
 *
 * Required: `lookups` (and `lookup`), `save`, `claim`, `release` and `delete`. Optional, each with its
 * flag so callers check before use: `info` and `exists` (`hasInfo`), `content` (`hasContent`),
 * `replace` (`hasReplace`); a hook has one when it overrides the method. Not in the hook, as the
 * service's own API: visibility and links, listing and filtering files, and the service's own
 * chunked uploads (Leyyo's are `@leyyo/file-chunked`).
 *
 * Every call may come again (a retried write, an event delivered at least once): `claim`,
 * `release` and `delete` are idempotent, and `save` with the same `idempotencyKey` answers the
 * same file.
 */
export abstract class FileHook {
  /** The name of the hook in `fileHooks`. */
  readonly name: string;

  /** Takes the name; only `create` of the subclass calls it, through its setup. */
  protected constructor(name: string) {
    this.name = name;
  }

  /** Whether `info` and `exists` work: the hook overrides `info`. */
  get hasInfo(): boolean {
    return this.info !== FileHook.prototype.info;
  }

  /** Whether `content` works (downloads through the service): the hook overrides it. */
  get hasContent(): boolean {
    return this.content !== FileHook.prototype.content;
  }

  /** Whether `replace` works: the hook overrides it. */
  get hasReplace(): boolean {
    return this.replace !== FileHook.prototype.replace;
  }

  /**
   * The lookups of the files of the ids, in their order; a file the service does not have (or does
   * not show) is left out. Leyyo sends many ids in one call.
   */
  abstract lookups(ids: readonly string[]): Promise<FileLookup[]>;

  /** The lookup of one file, or `undefined`; `lookups` of the one id unless the hook has its own. */
  async lookup(id: string): Promise<FileLookup | undefined> {
    return (await this.lookups([id]))[0];
  }

  /**
   * Makes a new file of the bytes, in the `newly` state, and gives its lookup. A `newly` file that no
   * record claims expires when the service says so.
   */
  abstract save(content: FileContent, input: FileSaveInput): Promise<FileLookup>;

  /** A record claims files: they are kept (and leave the `newly` state) while it keeps them. */
  abstract claim(input: FileClaim): Promise<void>;

  /** A record lets files go; without `files`, every file it keeps (the record was deleted). */
  abstract release(input: FileRelease): Promise<void>;

  /** Deletes the files, whoever keeps them; an id the service does not have is skipped. */
  abstract delete(ids: readonly string[]): Promise<void>;

  /**
   * What the service tells of a file: its lookup, state, version and owners; `undefined` when it has
   * none. Only when `hasInfo`.
   * @throws {DeveloperError} `leyyo.file.hook.unsupported` when the hook has no `info`.
   */
  info(id: string): Promise<FileInfo | undefined> {
    return Promise.reject(this._unsupported('info', 'hasInfo', { id }));
  }

  /**
   * Whether the service has the file; through `info` unless the hook has its own. Only when
   * `hasInfo`.
   * @throws {DeveloperError} `leyyo.file.hook.unsupported` when the hook has no `info`.
   */
  async exists(id: string): Promise<boolean> {
    return (await this.info(id)) !== undefined;
  }

  /**
   * The bytes of a file, or of a range of them, for a download through the service. Only when
   * `hasContent`.
   * @throws {DeveloperError} `leyyo.file.hook.unsupported` when the hook has no `content`.
   */
  content(id: string, range?: FileRange): Promise<FileContent> {
    return Promise.reject(this._unsupported('content', 'hasContent', { id, range }));
  }

  /**
   * Puts new bytes into a file under its id, raising its version; gives its new lookup. Only when
   * `hasReplace`.
   * @throws {DeveloperError} `leyyo.file.hook.unsupported` when the hook has no `replace`.
   */
  replace(id: string, _content: FileContent, input: FileReplaceInput): Promise<FileLookup> {
    return Promise.reject(
      this._unsupported('replace', 'hasReplace', { id, version: input.version }),
    );
  }

  /** Opens what the hook needs (a client, a connection); the lifecycle calls it at bootstrap. */
  open(): Promise<void> {
    return Promise.resolve();
  }

  /** Closes what `open` opened; the lifecycle calls it at shutdown. */
  close(): Promise<void> {
    return Promise.resolve();
  }

  private _unsupported(
    method: string,
    flag: string,
    call: Readonly<Record<string, unknown>>,
  ): DeveloperError {
    return new DeveloperError(
      'leyyo.file.hook.unsupported',
      `The file hook "${this.name}" has no ${method}`,
      {
        hook: this.name,
        method,
        call,
        hint: `${method} is optional in a file hook; the hook tells with ${flag} whether it has it.`,
        fix: `Check fileHooks.get('${this.name}').${flag} before calling ${method}, or use a hook whose service offers it.`,
      },
    );
  }
}

/**
 * The setup of a file hook: an SDK's `create(name?)` returns it (or a subclass with setup methods
 * of its own, `.configure(...)`), then `.attach()` builds the hook and adds it to `fileHooks`.
 * `.attach()` is optional: a setup left without it is attached when the application starts.
 *
 * ```ts
 * export class AcmeFileHook extends FileHook {
 *   static create(name?: string): FileHookSetup<AcmeFileHook> {
 *     return new FileHookSetup(name, (n) => new AcmeFileHook(n));
 *   }
 *   // lookups, save, claim, release, delete: calls of the Acme SDK
 * }
 * ```
 */
export class FileHookSetup<H extends FileHook = FileHook> {
  private readonly _name: string;
  private readonly _build: (name: string) => H;
  private _hook: H | undefined;

  /**
   * Takes the name (`main` when missing) and how the hook is made: a closure that calls the
   * protected constructor of the SDK's class.
   * @throws {DeveloperError} `leyyo.file.hook.invalid-name`; `leyyo.core.pool.attach-from-package`
   * when a package other than the SDK that creates it sets a hook up.
   */
  constructor(name: string | undefined, build: (name: string) => H) {
    const given = name ?? FILE_HOOK_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.file.hook.invalid-name',
        `A file hook is named in kebab-case, not "${given}"`,
        { name: given, fix: "AcmeFileHook.create('images')" },
      );
    }
    attachGuard.check({ kind: 'file hook', name: given, owner: OWNER, skipCreator: true });
    this._name = given;
    this._build = build;
    fileHooks.$leyyo.track(this);
  }

  /** The name the setup attaches under. */
  get name(): string {
    return this._name;
  }

  /** Whether `attach()` ran. */
  get isAttached(): boolean {
    return this._hook !== undefined;
  }

  /**
   * Builds the hook and adds it to `fileHooks`; returns it.
   * @throws {DeveloperError} `leyyo.file.hook.attached` for a second call,
   * `leyyo.file.hook.name-taken`, `leyyo.file.hook.not-hook`.
   */
  attach(): H {
    if (this._hook !== undefined) {
      throw new DeveloperError(
        'leyyo.file.hook.attached',
        `The file hook "${this._name}" is attached already`,
        { name: this._name, fix: 'Call .attach() once per setup.' },
      );
    }
    const hook = this._build(this._name);
    if (!(hook instanceof FileHook)) {
      throw new DeveloperError(
        'leyyo.file.hook.not-hook',
        `The setup of the file hook "${this._name}" built no FileHook`,
        {
          name: this._name,
          hint: 'Leyyo calls the hook through the methods of FileHook; an object of another shape would fail later, at the first call.',
          fix: 'Extend FileHook in the SDK: class AcmeFileHook extends FileHook { ... }.',
        },
      );
    }
    fileHooks.$leyyo.add(hook);
    this._hook = hook;
    return hook;
  }

  /**
   * Throws when the setup was attached; a subclass calls it first in each of its setup methods.
   * @throws {DeveloperError} `leyyo.file.hook.attached`.
   */
  protected assertOpen(method: string): void {
    if (this._hook !== undefined) {
      throw new DeveloperError(
        'leyyo.file.hook.attached',
        `.${method}(...) of the file hook "${this._name}" after it was attached`,
        { name: this._name, method },
      );
    }
  }
}
