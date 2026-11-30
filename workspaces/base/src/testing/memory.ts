import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { DeveloperError } from '@leyyo/core';
import type { FileLookup } from '@leyyo/file-types';
import { FileNotFoundError } from '../errors/file-not-found.error.ts';
import { FileVersionConflictError } from '../errors/file-version-conflict.error.ts';
import { FileHook, FileHookSetup } from '../file-hook.ts';
import type { FileState } from '../file-state.ts';
import type {
  FileClaim,
  FileContent,
  FileInfo,
  FileOwner,
  FileRange,
  FileRelease,
  FileReplaceInput,
  FileSaveInput,
} from '../types.ts';

/** The most files a memory hook keeps. */
const MAX_FILES = 10_000;

/** A call the memory hook was asked, in order (`calls`). */
export interface FileHookCall {
  readonly op: 'lookups' | 'save' | 'claim' | 'release' | 'delete' | 'info' | 'content' | 'replace';
  /** The ids of the call; for `save` the id it made. */
  readonly files: readonly string[];
  /** The owner of a `claim` or `release`. */
  readonly owner?: FileOwner;
  /** What a `save` was given besides the bytes. */
  readonly input?: FileSaveInput;
}

/** A file of the memory hook. */
interface Entry {
  lookup: FileLookup;
  bytes: Uint8Array;
  state: FileState;
  readonly createdAt: string;
  version: number;
  /** The owners by `urn` and `id`. */
  readonly owners: Map<string, FileOwner>;
}

/**
 * A file hook in memory, for tests only (`prv.6.8`): it keeps the files and every call it was
 * asked (`calls`), so a test checks what Leyyo claimed and released. It has every optional
 * capability (`info`, `exists`, `content`, `replace`). Its documented subset of a file service:
 *
 * - a saved file is `newly`; `claim` makes it `claimed` and adds the owner; a claim of a file it
 *   does not have fails with `FileNotFoundError`;
 * - a file that the last owner released is deleted at once (a real service may wait, or keep it);
 * - `expireNewly()` deletes the `newly` files, as a service does with those nobody claimed;
 * - `url` is `memory://{hook}/{id}`; it never checks who may read a file;
 * - it keeps at most 10,000 files and refuses more.
 *
 * ```ts
 * const hook = FileHookMemory.create().attach();
 * const lookup = await hook.save(content, { name: 'a.png', mimeType: 'image/png' });
 * ```
 */
export class FileHookMemory extends FileHook {
  private readonly _files = new Map<string, Entry>();
  private readonly _byKey = new Map<string, string>();
  private readonly _calls: FileHookCall[] = [];

  /** The setup of a memory hook, `main` when no name is given. */
  static create(name?: string): FileHookSetup<FileHookMemory> {
    return new FileHookSetup(name, (n) => new FileHookMemory(n));
  }

  /** Every call the hook was asked, in order. */
  get calls(): readonly FileHookCall[] {
    return [...this._calls];
  }

  /** The ids of the files it keeps. */
  get ids(): readonly string[] {
    return [...this._files.keys()];
  }

  /**
   *
   */
  lookups(ids: readonly string[]): Promise<FileLookup[]> {
    this._calls.push({ op: 'lookups', files: [...ids] });
    return Promise.resolve(
      ids.flatMap((id) => {
        const entry = this._files.get(id);
        return entry === undefined ? [] : [{ ...entry.lookup }];
      }),
    );
  }

  /**
   *
   */
  async save(content: FileContent, input: FileSaveInput): Promise<FileLookup> {
    const known =
      input.idempotencyKey === undefined ? undefined : this._byKey.get(input.idempotencyKey);
    const repeated = known === undefined ? undefined : this._files.get(known);
    if (repeated !== undefined) {
      this._calls.push({ op: 'save', files: [repeated.lookup.id], input });
      return { ...repeated.lookup };
    }
    if (this._files.size >= MAX_FILES) {
      throw new DeveloperError(
        'leyyo.file.memory-full',
        'The memory file hook keeps at most 10,000 files',
        {
          fix: 'Use the hook of a file service outside tests.',
        },
      );
    }
    const bytes = await this._read(content);
    const id = randomUUID();
    const lookup: FileLookup = {
      id,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: bytes.length,
      url: `memory://${this.name}/${id}`,
    };
    this._files.set(id, {
      lookup,
      bytes,
      state: 'newly',
      createdAt: new Date().toISOString(),
      version: 1,
      owners: new Map(),
    });
    if (input.idempotencyKey !== undefined) {
      this._byKey.set(input.idempotencyKey, id);
    }
    this._calls.push({ op: 'save', files: [id], input });
    return { ...lookup };
  }

  /**
   *
   */
  claim(input: FileClaim): Promise<void> {
    this._calls.push({ op: 'claim', files: [...input.files], owner: input.owner });
    const missing = input.files.find((id) => !this._files.has(id));
    if (missing !== undefined) {
      return Promise.reject(new FileNotFoundError({ id: missing }));
    }
    for (const id of input.files) {
      const entry = this._files.get(id);
      if (entry !== undefined) {
        entry.owners.set(this._ownerKey(input.owner), input.owner);
        entry.state = 'claimed';
      }
    }
    return Promise.resolve();
  }

  /**
   *
   */
  release(input: FileRelease): Promise<void> {
    const key = this._ownerKey(input.owner);
    const ids =
      input.files ??
      [...this._files].filter(([, entry]) => entry.owners.has(key)).map(([id]) => id);
    this._calls.push({
      op: 'release',
      files: input.files === undefined ? [] : [...ids],
      owner: input.owner,
    });
    for (const id of ids) {
      const entry = this._files.get(id);
      if (entry?.owners.delete(key) === true && entry.owners.size === 0) {
        this._remove(id);
      }
    }
    return Promise.resolve();
  }

  /**
   *
   */
  delete(ids: readonly string[]): Promise<void> {
    this._calls.push({ op: 'delete', files: [...ids] });
    for (const id of ids) {
      this._remove(id);
    }
    return Promise.resolve();
  }

  /**
   *
   */
  override info(id: string): Promise<FileInfo | undefined> {
    this._calls.push({ op: 'info', files: [id] });
    const entry = this._files.get(id);
    return Promise.resolve(
      entry === undefined
        ? undefined
        : {
            ...entry.lookup,
            state: entry.state,
            createdAt: entry.createdAt,
            version: entry.version,
            owners: [...entry.owners.values()],
          },
    );
  }

  /**
   *
   */
  override content(id: string, range?: FileRange): Promise<FileContent> {
    this._calls.push({ op: 'content', files: [id] });
    const entry = this._files.get(id);
    if (entry === undefined) {
      return Promise.reject(new FileNotFoundError({ id }));
    }
    const bytes =
      range === undefined
        ? entry.bytes
        : entry.bytes.subarray(range.startBytes, (range.endBytes ?? entry.bytes.length - 1) + 1);
    return Promise.resolve(Readable.from([bytes]));
  }

  /**
   *
   */
  override async replace(
    id: string,
    content: FileContent,
    input: FileReplaceInput,
  ): Promise<FileLookup> {
    this._calls.push({ op: 'replace', files: [id] });
    const entry = this._files.get(id);
    if (entry === undefined) {
      throw new FileNotFoundError({ id });
    }
    if (entry.version !== input.version) {
      throw new FileVersionConflictError({ id, version: entry.version, given: input.version });
    }
    entry.bytes = await this._read(content);
    entry.version++;
    entry.lookup = {
      ...entry.lookup,
      mimeType: input.mimeType,
      sizeBytes: entry.bytes.length,
      ...(input.name === undefined ? {} : { name: input.name }),
    };
    return { ...entry.lookup };
  }

  /** Deletes the `newly` files, as a service does with those nobody claimed; gives how many. */
  expireNewly(): number {
    const ids = [...this._files].filter(([, e]) => e.state === 'newly').map(([id]) => id);
    for (const id of ids) {
      this._remove(id);
    }
    return ids.length;
  }

  private _remove(id: string): void {
    this._files.delete(id);
    for (const [key, value] of this._byKey) {
      if (value === id) {
        this._byKey.delete(key);
      }
    }
  }

  private _ownerKey(owner: FileOwner): string {
    return `${owner.urn}\u0000${owner.id}`;
  }

  private async _read(content: FileContent): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const part of content) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
}
