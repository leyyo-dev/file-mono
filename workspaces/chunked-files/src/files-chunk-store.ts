import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  open as openFile,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { config, DeveloperError, logger } from '@leyyo/core';
import {
  canRemoveUpload,
  createChunkDigest,
  type ChunkDigest,
  type ChunkCompletion,
  type ChunkedUploadAnswer,
  type ChunkedUploadRecord,
  type ChunkPart,
  type ChunkPartWrite,
  type ChunkWrite,
} from '@leyyo/file-chunked';
import { ChunkedFilesConfig } from './config/chunked-files.config.ts';
import { fileOwner } from './file-owner.ts';
import type {
  ChunkStreamWrite,
  ChunkStreamWritten,
  FilesChunkStore,
  FilesChunkStoreOptions,
} from './types.ts';

/** An upload as its `upload.json` keeps it: the record and the parts written to the bucket. */
interface Entry {
  readonly record: ChunkedUploadRecord;
  readonly parts: readonly ChunkPart[];
}

/** A chunk file of an upload: `<start>.chunk`, or `<start>.<owner>.open` while it arrives. */
interface ChunkFile {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

const log = logger.named('leyyo.file.chunked.FilesChunkStore');

/** The ids the uploader makes (base64url); anything else names no folder. */
const ID = /^[\w-]+$/;
const RECORD = 'upload.json';
const CHUNK = /^(\d+)\.chunk$/;
const OPEN = /^(\d+)(?:\.[\w-]+)?\.open$/;
/** What the folder of an upload whose record is damaged is renamed with; no id has a dot. */
const DAMAGED = '.damaged';

/** The most records read at once, so a folder of many uploads never uses up the open files. */
const MAX_OPEN_RECORDS = 32;

/**
 * `undefined` for a file or a folder that does not exist. Any other failure (EMFILE, EIO, EACCES)
 * is thrown: taken for "no such upload", it would answer 404 or give up an upload that is whole.
 */
function whenMissing(e: unknown): undefined {
  const { code } = e as NodeJS.ErrnoException;
  if (code !== 'ENOENT' && code !== 'ENOTDIR') {
    throw e;
  }
  return undefined;
}

/** The largest chunk: one file, so only the body the server reads into memory limits it. */
const MAX_CHUNK_BYTES = 1_073_741_824;

/** How much of a chunk file `chunks` reads at a time. */
const READ_BYTES = 1_048_576;

/** How many bytes of an open chunk may wait for the write that runs before the source waits. */
const WRITE_AHEAD_BYTES = 1_048_576;

type FileHandle = Awaited<ReturnType<typeof openFile>>;

/**
 * The writer of an open chunk. A piece is written as soon as the file is free; the pieces that
 * arrive while a write runs go out together in the next one, so a fast sender costs a call of the
 * file system per batch, not one per piece of the socket (file-236). Nothing waits for a batch to
 * fill: what arrived is in the write that runs or in the one right behind it, so a kill keeps what
 * it kept before. The digest and the size count what was written.
 */
class OpenChunkWriter {
  private _sizeBytes = 0;
  private _queue: Uint8Array[] = [];
  private _queuedBytes = 0;
  private _writing: Promise<void> | undefined;
  private _failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly _handle: FileHandle,
    private readonly _hash: ChunkDigest,
  ) {}

  /** The bytes written so far. */
  get sizeBytes(): number {
    return this._sizeBytes;
  }

  /**
   * Takes a piece. Gives a promise to wait for when a megabyte waits behind the running write (or
   * a write failed: it rejects with that failure), else nothing.
   */
  add(piece: Uint8Array): Promise<void> | undefined {
    if (this._failure !== undefined) {
      return this.end();
    }
    if (piece.length > 0) {
      this._queue.push(piece);
      this._queuedBytes += piece.length;
      this._writing ??= this._drain();
    }
    return this._queuedBytes >= WRITE_AHEAD_BYTES ? this.end() : undefined;
  }

  /**
   * Waits until every piece taken is written.
   * @throws {unknown} The failure of a write; the pieces behind it were not written.
   */
  async end(): Promise<void> {
    await this._writing;
    if (this._failure !== undefined) {
      throw this._failure.error;
    }
  }

  private async _drain(): Promise<void> {
    try {
      while (this._queue.length > 0) {
        const batch = this._queue;
        this._queue = [];
        this._queuedBytes = 0;
        await this._write(batch);
      }
    } catch (e) {
      this._failure = { error: e };
      this._queue = [];
      this._queuedBytes = 0;
    } finally {
      this._writing = undefined;
    }
  }

  /** Writes the pieces in order at the position of the file, in one call when the system takes it. */
  private async _write(batch: readonly Uint8Array[]): Promise<void> {
    const [first] = batch;
    let skip =
      batch.length === 1 && first !== undefined
        ? (await this._handle.write(first, 0, first.length)).bytesWritten
        : (await this._handle.writev(batch)).bytesWritten;
    this._count(batch, skip);
    // A short write: the rest piece by piece.
    for (const piece of batch) {
      let done = Math.min(skip, piece.length);
      skip -= done;
      while (done < piece.length) {
        const { bytesWritten } = await this._handle.write(piece, done, piece.length - done);
        this._count([piece.subarray(done, done + bytesWritten)], bytesWritten);
        done += bytesWritten;
      }
    }
  }

  /** Counts the first `written` bytes of the pieces into the size and the digest. */
  private _count(pieces: readonly Uint8Array[], written: number): void {
    let left = written;
    for (const piece of pieces) {
      if (left <= 0) {
        return;
      }
      const part = left >= piece.length ? piece : piece.subarray(0, left);
      this._hash.update(part);
      this._sizeBytes += part.length;
      left -= part.length;
    }
  }
}

/**
 * The uploads in a folder, a folder per upload: its record (`upload.json`) and its chunks
 * (`<start>.chunk`) until a part or the completion takes them. Durable across restarts and kills:
 * a record and a whole chunk are written under a temporary name and renamed, so a crash leaves the
 * old file or the new one; an open chunk (`appendStream`) is kept up to its last written byte.
 * The changes of an upload run one after the other in this process (a queue per upload), so pods
 * share a folder only on a shared volume with the calls of an upload kept on one pod.
 */
class FilesChunkStoreImpl implements FilesChunkStore {
  readonly maxChunkBytes = MAX_CHUNK_BYTES;
  private _folder: string | undefined;
  private _opening: Promise<void> | undefined;
  private readonly _queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly _name: string,
    private readonly _options: FilesChunkStoreOptions,
  ) {}

  get name(): string {
    return `files:${this._name}`;
  }

  get folder(): string | undefined {
    return this._folder;
  }

  open(): Promise<void> {
    // Several uploaders may open one store: the folder is checked and recovered once.
    this._opening ??= this._open().catch((e: unknown) => {
      // The next open tries again: the volume may be there by then.
      this._opening = undefined;
      throw e;
    });
    return this._opening;
  }

  async create(record: ChunkedUploadRecord): Promise<void> {
    await mkdir(this._dirOf(record.id), { recursive: true });
    await this._save({ record, parts: [] });
  }

  async find(id: string): Promise<ChunkedUploadRecord | undefined> {
    return (await this._read(id))?.record;
  }

  async countActive(callerKey: string, nowMs: number): Promise<number> {
    // A record that cannot be read fails the count: the limit of a caller never lets one more in.
    const records = await this._records((e) => {
      throw e;
    });
    return records.filter(
      (r) => r.callerKey === callerKey && r.state === 'uploading' && r.expiresAtMs > nowMs,
    ).length;
  }

  append(id: string, write: ChunkWrite): Promise<boolean> {
    return this._alone(id, async () => {
      const entry = await this._read(id);
      if (!this._takes(entry, write.startBytes) || entry === undefined) {
        return false;
      }
      // The chunk first: a crash before the record moves leaves a file at the old offset, which
      // is never read and is replaced by the chunk that comes there.
      await this._replace(this._chunkPath(id, write.startBytes), write.bytes);
      await this._save(
        this._movedTo(entry, write.startBytes + write.bytes.length, {
          startBytes: write.chunkStartBytes ?? write.startBytes,
          digest: write.digest,
          expiresAtMs: write.expiresAtMs,
        }),
      );
      return true;
    });
  }

  appendPart(id: string, write: ChunkPartWrite): Promise<boolean> {
    return this._alone(id, async () => {
      const entry = await this._read(id);
      if (!this._takes(entry, write.startBytes) || entry === undefined) {
        return false;
      }
      const { part, chunkStartBytes, digest, expiresAtMs } = write;
      // One file, renamed into place: the offset and the part move together.
      const chunk = { startBytes: chunkStartBytes, digest, expiresAtMs };
      const moved = this._movedTo(entry, part.endBytes, chunk);
      await this._save({ ...moved, parts: this._withPart(entry, part) });
      await this._dropCovered(id, part.endBytes);
      return true;
    });
  }

  appendStream(id: string, write: ChunkStreamWrite): Promise<ChunkStreamWritten | undefined> {
    return this._alone(id, async () => {
      const found = await this._read(id);
      if (!this._takes(found, write.startBytes) || found === undefined) {
        return undefined;
      }
      // The expiry first, so an upload recovered after a kill does not expire early.
      const record = { ...found.record, expiresAtMs: write.expiresAtMs };
      const entry: Entry = { ...found, record };
      await this._save(entry);
      return fileOwner.writing(this._openPath(id, write.startBytes), () =>
        this._appendOpen(entry, write),
      );
    });
  }

  claim(id: string, nowMs: number, untilMs: number, claim?: string): Promise<boolean> {
    return this._change(id, (r) =>
      r.offsetBytes === r.lengthBytes &&
      (r.state === 'uploading' || (r.state === 'completing' && (r.claimedUntilMs ?? 0) <= nowMs))
        ? { ...r, state: 'completing', claimedUntilMs: untilMs, completionClaim: claim }
        : undefined,
    );
  }

  renewClaim(id: string, claim: string, untilMs: number): Promise<boolean> {
    return this._change(id, (r) =>
      r.state === 'completing' && r.completionClaim === claim
        ? { ...r, claimedUntilMs: untilMs }
        : undefined,
    );
  }

  settleCompletion(id: string, claim: string, outcome: ChunkCompletion): Promise<boolean> {
    return this._alone(id, async () => {
      const entry = await this._read(id);
      if (entry?.record.state !== 'completing' || entry.record.completionClaim !== claim) {
        return false;
      }
      if (outcome.kind === 'discard') {
        await rm(this._dirOf(id), { recursive: true, force: true });
      } else if (outcome.kind === 'release') {
        await this._save({ ...entry, record: this._released(entry.record) });
      } else {
        await this._finish(entry.record, outcome.expiresAtMs, outcome.answer);
      }
      return true;
    });
  }

  async release(id: string): Promise<void> {
    await this._change(id, (r) => this._released(r));
  }

  async finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void> {
    await this._alone(id, async () => {
      const entry = await this._read(id);
      if (entry !== undefined) {
        await this._finish(entry.record, expiresAtMs, answer);
      }
    });
  }

  /**
   * The chunks in the order of their starts, from `fromBytes` on, a mebibyte at a time.
   * @yields {Uint8Array} Bytes of a chunk.
   */
  async *chunks(id: string, fromBytes = 0): AsyncIterable<Uint8Array> {
    const offset = (await this._read(id))?.record.offsetBytes ?? 0;
    let position: number | undefined;
    for (const chunk of await this._chunkFiles(id, CHUNK)) {
      if (chunk.end > (position ?? fromBytes) && chunk.start < offset) {
        if (position !== undefined && chunk.start > position) {
          // Bytes are missing: nothing of a later chunk, so the file never closes over the gap.
          return;
        }
        // Each byte once, also when a chunk file reaches into the next one.
        const start = Math.max(0, (position ?? fromBytes) - chunk.start);
        const end = Math.min(chunk.end, offset) - chunk.start - 1;
        if (start > end) {
          continue;
        }
        position = chunk.start + end + 1;
        for await (const piece of createReadStream(chunk.path, {
          start,
          end,
          highWaterMark: READ_BYTES,
        })) {
          yield piece as Uint8Array;
        }
      }
    }
  }

  async read(id: string, fromBytes: number, into: Uint8Array): Promise<number> {
    const offset = (await this._read(id))?.record.offsetBytes ?? 0;
    let filled = 0;
    for (const chunk of await this._chunkFiles(id, CHUNK)) {
      const from = fromBytes + filled;
      const end = Math.min(chunk.end, offset);
      if (filled === into.length || chunk.start > from) {
        // Full, or the bytes at `from` are gone (a part took them): nothing of a later chunk.
        break;
      }
      if (end > from) {
        const wanted = Math.min(end - from, into.length - filled);
        const read = await this._readRange(chunk.path, from - chunk.start, into, filled, wanted);
        filled += read;
        if (read < wanted) {
          break;
        }
      }
    }
    return filled;
  }

  async keepPart(id: string, part: ChunkPart): Promise<void> {
    await this._alone(id, async () => {
      const entry = await this._read(id);
      if (entry === undefined) {
        return;
      }
      await this._save({ ...entry, parts: this._withPart(entry, part) });
      await this._dropCovered(id, part.endBytes);
    });
  }

  async parts(id: string): Promise<readonly ChunkPart[]> {
    const parts = (await this._read(id))?.parts ?? [];
    return [...parts].sort((a, b) => a.partNumber - b.partNumber);
  }

  markAssembled(id: string, claim?: string): Promise<boolean> {
    return this._change(id, (r) =>
      r.multipart !== undefined &&
      (claim === undefined || (r.state === 'completing' && r.completionClaim === claim))
        ? { ...r, multipart: { ...r.multipart, isAssembled: true } }
        : undefined,
    );
  }

  async remove(id: string): Promise<void> {
    if (ID.test(id)) {
      await this._alone(id, () => rm(this._dirOf(id), { recursive: true, force: true }));
    }
  }

  removeInactive(
    id: string,
    nowMs: number,
    expiredOnly = false,
  ): Promise<ChunkedUploadRecord | undefined> {
    return this._alone(id, async () => {
      const record = (await this._read(id))?.record;
      if (record === undefined || !canRemoveUpload(record, nowMs, expiredOnly)) {
        return undefined;
      }
      await rm(this._dirOf(id), { recursive: true, force: true });
      return record;
    });
  }

  async expired(nowMs: number, limit: number): Promise<readonly string[]> {
    // One that cannot be read now is left for the next sweep.
    const records = await this._records(() => undefined);
    return records
      .filter((r) => canRemoveUpload(r, nowMs, true))
      .slice(0, limit)
      .map((r) => r.id);
  }

  /** Resolves the folder, makes it and recovers what a crash left. */
  private async _open(): Promise<void> {
    const folder = this._folderOf();
    await mkdir(folder, { recursive: true });
    this._folder = folder;
    await this._recover();
  }

  /**
   * The folder of the store: `folder` of its options, else `<FILE_CHUNKED_FILES_FOLDER>/<name>`.
   * @throws {DeveloperError} `leyyo.file.chunked.files.no-folder` when neither is given.
   */
  private _folderOf(): string {
    if (this._options.folder !== undefined && this._options.folder.trim() !== '') {
      return this._options.folder;
    }
    const root = config.get(ChunkedFilesConfig).folder;
    if (root === undefined || root.trim() === '') {
      throw new DeveloperError(
        'leyyo.file.chunked.files.no-folder',
        `The chunk store "${this._name}" names no folder`,
        {
          name: this._name,
          fix: `ChunkedFiles.create('${this._name}').configure({ folder: '/data/uploads' }).attach(), or set FILE_CHUNKED_FILES_FOLDER.`,
        },
      );
    }
    return join(root, this._name);
  }

  /**
   * What a crash or a kill left: temporary files are dropped; the open chunk of an upload at its
   * offset is kept (its bytes count, `HEAD` answers after them), any other open chunk is dropped.
   * A file another process still writes (a pod on the same volume) is not touched (`fileOwner`).
   */
  private async _recover(): Promise<void> {
    for (const id of await readdir(this._dir())) {
      if (ID.test(id)) {
        try {
          await this._recoverUpload(id);
        } catch (e) {
          // One upload that cannot be read stops neither the start nor the others.
          log.warn('an upload of the chunk store could not be recovered; it is left as it is', {
            store: this._name,
            upload: id,
            error: e,
          });
        }
      }
    }
  }

  private async _recoverUpload(id: string): Promise<void> {
    // Read first: nothing of an upload is dropped while its record cannot be read.
    const entry = await this._read(id);
    const names = (await readdir(this._dirOf(id)).catch(whenMissing)) ?? [];
    for (const name of names.filter((n) => n.endsWith('.tmp'))) {
      const path = join(this._dirOf(id), name);
      if (await fileOwner.isLeft(path)) {
        await rm(path, { force: true });
      }
    }
    for (const open of await this._chunkFiles(id, OPEN)) {
      if (!(await fileOwner.isLeft(open.path))) {
        continue;
      }
      const room = entry === undefined ? 0 : entry.record.lengthBytes - open.start;
      const sizeBytes = Math.min(open.end - open.start, room);
      if (entry?.record.state !== 'uploading' || entry.record.offsetBytes !== open.start) {
        await rm(open.path, { force: true });
      } else if (sizeBytes > 0) {
        await truncate(open.path, sizeBytes);
        await rename(open.path, this._chunkPath(id, open.start));
        // The digest of a cut chunk is unknown: a repeat of it is answered as a new chunk.
        const chunk = { startBytes: open.start, digest: undefined };
        await this._save(this._movedTo(entry, open.start + sizeBytes, chunk));
      } else {
        await rm(open.path, { force: true });
      }
    }
  }

  /** Writes the open chunk of `appendStream` as its bytes arrive, then moves the offset. */
  private async _appendOpen(entry: Entry, write: ChunkStreamWrite): Promise<ChunkStreamWritten> {
    const { id } = entry.record;
    const path = this._openPath(id, write.startBytes);
    const room = entry.record.lengthBytes - write.startBytes;
    const hash = write.chunk?.hash ?? createChunkDigest();
    let takenBytes = 0;
    let isPastLength = false;
    let failure: unknown;
    const handle = await openFile(path, 'w');
    const writer = new OpenChunkWriter(handle, hash);
    try {
      try {
        for await (const piece of write.bytes) {
          const left = room - takenBytes;
          const kept = piece.length > left ? piece.subarray(0, left) : piece;
          takenBytes += kept.length;
          const waited = writer.add(kept);
          if (waited !== undefined) {
            await waited;
          }
          if (kept.length < piece.length) {
            isPastLength = true;
            break;
          }
        }
      } finally {
        // What arrived before a source failed is written too.
        await writer.end();
      }
    } catch (e) {
      failure = e;
    } finally {
      await handle.close();
    }
    const { sizeBytes } = writer;
    const digest = hash.digest('hex');
    if (sizeBytes === 0) {
      await rm(path, { force: true });
    } else {
      await rename(path, this._chunkPath(id, write.startBytes));
      await this._save(
        this._movedTo(entry, write.startBytes + sizeBytes, {
          startBytes: write.chunk?.startBytes ?? write.startBytes,
          digest,
        }),
      );
    }
    return { sizeBytes, digest, isPastLength, ...(failure === undefined ? {} : { failure }) };
  }

  /** Whether the upload takes a chunk at `startBytes`. */
  private _takes(entry: Entry | undefined, startBytes: number): boolean {
    return entry?.record.state === 'uploading' && entry.record.offsetBytes === startBytes;
  }

  /** The entry with the offset moved to `offsetBytes` and the last chunk of the client. */
  private _movedTo(
    entry: Entry,
    offsetBytes: number,
    chunk: {
      readonly startBytes: number;
      readonly digest: string | undefined;
      readonly expiresAtMs?: number;
    },
  ): Entry {
    return {
      ...entry,
      record: {
        ...entry.record,
        offsetBytes,
        expiresAtMs: chunk.expiresAtMs ?? entry.record.expiresAtMs,
        lastStartBytes: chunk.startBytes,
        lastDigest: chunk.digest,
      },
    };
  }

  /** The parts of an entry with `part`, in place of one of its number. */
  private _withPart(entry: Entry, part: ChunkPart): readonly ChunkPart[] {
    return [...entry.parts.filter((p) => p.partNumber !== part.partNumber), { ...part }];
  }

  /** Removes the chunk files that end at or before `endBytes`: a kept part has their bytes. */
  private async _dropCovered(id: string, endBytes: number): Promise<void> {
    for (const chunk of await this._chunkFiles(id, CHUNK)) {
      if (chunk.end <= endBytes) {
        await rm(chunk.path, { force: true });
      }
    }
  }

  /** Reads `length` bytes of a file from `position` into `into` at `at`; how many were there. */
  private async _readRange(
    path: string,
    position: number,
    into: Uint8Array,
    at: number,
    length: number,
  ): Promise<number> {
    const handle = await openFile(path, 'r');
    try {
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(into, at + done, length - done, position + done);
        if (bytesRead === 0) {
          break;
        }
        done += bytesRead;
      }
      return done;
    } finally {
      await handle.close();
    }
  }

  /** Runs the changes of one upload one after the other, so two calls at once never both win. */
  private _alone<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this._queues.get(id) ?? Promise.resolve()).then(work);
    const tail: Promise<void> = run
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this._queues.get(id) === tail) {
          this._queues.delete(id);
        }
      });
    this._queues.set(id, tail);
    return run;
  }

  /** Replaces the record by what `change` makes of it; `false` when it makes nothing. */
  private _change(
    id: string,
    change: (record: ChunkedUploadRecord) => ChunkedUploadRecord | undefined,
  ): Promise<boolean> {
    return this._alone(id, async () => {
      const entry = await this._read(id);
      const record = entry === undefined ? undefined : change(entry.record);
      if (entry === undefined || record === undefined) {
        return false;
      }
      await this._save({ ...entry, record });
      return true;
    });
  }

  private _released(record: ChunkedUploadRecord): ChunkedUploadRecord {
    return { ...record, state: 'uploading', claimedUntilMs: undefined, completionClaim: undefined };
  }

  /** Marks an upload `done`: only its record stays, with the answer of its completion. */
  private async _finish(
    record: ChunkedUploadRecord,
    expiresAtMs: number,
    answer: ChunkedUploadAnswer | undefined,
  ): Promise<void> {
    await this._save({
      record: { ...this._released(record), state: 'done', expiresAtMs, answer },
      parts: [],
    });
    for (const chunk of await this._chunkFiles(record.id, CHUNK)) {
      await rm(chunk.path, { force: true });
    }
  }

  private async _read(id: string): Promise<Entry | undefined> {
    const text = ID.test(id)
      ? await readFile(join(this._dirOf(id), RECORD), 'utf8').catch(whenMissing)
      : undefined;
    return text === undefined ? undefined : (this._parse(id, text) ?? this._setAside(id));
  }

  /** The entry of a record's text; `undefined` when it is not whole (a power loss, an edit). */
  private _parse(id: string, text: string): Entry | undefined {
    try {
      const entry = JSON.parse(text) as Partial<Entry> | null;
      const record = entry?.record as Partial<ChunkedUploadRecord> | undefined;
      return record?.id === id &&
        typeof record.offsetBytes === 'number' &&
        typeof record.lengthBytes === 'number' &&
        Array.isArray(entry?.parts)
        ? (entry as Entry)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Renames the folder of an upload whose record is damaged, so it stops neither the count of a
   * caller's uploads nor the sweep nor the start; its chunks stay there for a person to look at.
   */
  private async _setAside(id: string): Promise<undefined> {
    const path = `${this._dirOf(id)}${DAMAGED}`;
    try {
      await rename(this._dirOf(id), path);
    } catch (e) {
      // Another call set it aside.
      whenMissing(e);
      return;
    }
    log.error('the record of an upload is damaged; its folder was set aside', {
      store: this._name,
      upload: id,
      folder: path,
    });
    return undefined;
  }

  private _save(entry: Entry): Promise<void> {
    return this._replace(join(this._dirOf(entry.record.id), RECORD), JSON.stringify(entry));
  }

  /** Writes a file under a name of its own and renames it, so nobody reads half of it. */
  private async _replace(path: string, content: string | Uint8Array): Promise<void> {
    const temp = `${path}.${fileOwner.tag}.${randomUUID()}.tmp`;
    await fileOwner.writing(temp, async () => {
      await writeFile(temp, content);
      await rename(temp, path);
    });
  }

  /** The records of every upload, `MAX_OPEN_RECORDS` read at once; `onFailure` for one that fails. */
  private async _records(onFailure: (e: unknown) => undefined): Promise<ChunkedUploadRecord[]> {
    const ids = await readdir(this._dir());
    const records: ChunkedUploadRecord[] = [];
    for (let at = 0; at < ids.length; at += MAX_OPEN_RECORDS) {
      const batch = ids.slice(at, at + MAX_OPEN_RECORDS);
      const entries = await Promise.all(batch.map((id) => this._read(id).catch(onFailure)));
      records.push(...entries.flatMap((e) => (e === undefined ? [] : [e.record])));
    }
    return records;
  }

  /** The chunk files of an upload whose names match `pattern`, in the order of their starts. */
  private async _chunkFiles(id: string, pattern: RegExp): Promise<ChunkFile[]> {
    const names = (await readdir(this._dirOf(id)).catch(whenMissing)) ?? [];
    const files: ChunkFile[] = [];
    for (const name of names) {
      const start = pattern.exec(name)?.[1];
      const path = join(this._dirOf(id), name);
      const info = start === undefined ? undefined : await stat(path).catch(whenMissing);
      if (start !== undefined && info !== undefined) {
        files.push({ path, start: Number(start), end: Number(start) + info.size });
      }
    }
    return files.sort((a, b) => a.start - b.start);
  }

  private _chunkPath(id: string, startBytes: number): string {
    return join(this._dirOf(id), `${String(startBytes)}.chunk`);
  }

  /** The open chunk this process writes. */
  private _openPath(id: string, startBytes: number): string {
    return join(this._dirOf(id), `${String(startBytes)}.${fileOwner.tag}.open`);
  }

  /**
   * The folder of an upload.
   * @throws {DeveloperError} `leyyo.file.chunked.files.invalid-id` for an id that is not base64url.
   */
  private _dirOf(id: string): string {
    if (!ID.test(id)) {
      throw new DeveloperError(
        'leyyo.file.chunked.files.invalid-id',
        'An upload id names a folder: base64url only',
        { id, fix: 'Let the uploader make the ids.' },
      );
    }
    return join(this._dir(), id);
  }

  /**
   * The folder of the store.
   * @throws {DeveloperError} `leyyo.file.chunked.files.not-open` before `open`.
   */
  private _dir(): string {
    if (this._folder === undefined) {
      throw new DeveloperError(
        'leyyo.file.chunked.files.not-open',
        `The chunk store "${this._name}" is not open`,
        { name: this._name, hint: 'The uploader that names the store opens it.' },
      );
    }
    return this._folder;
  }
}

/** A new chunk store on the file system; `ChunkedFiles` builds it. */
export function filesChunkStore(name: string, options: FilesChunkStoreOptions): FilesChunkStore {
  return new FilesChunkStoreImpl(name, options);
}
