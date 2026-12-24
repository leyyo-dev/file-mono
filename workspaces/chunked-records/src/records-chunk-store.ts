import { randomBytes } from 'node:crypto';
import { ConflictError, DeveloperError } from '@leyyo/core';
import {
  RECORD_MAX_LIMIT,
  RecordCollection,
  RecordConflictError,
  StoreMissingError,
  storeMatcher,
  type StoreAfter,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import { canRemoveUpload } from '@leyyo/file-chunked';
import type {
  ChunkPart,
  ChunkPartWrite,
  ChunkCompletion,
  ChunkWrite,
  ChunkedUploadAnswer,
  ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { chunkChain, type ChunkLink } from './chunk-chain.ts';
import { keptParts } from './kept-parts.ts';
import { recordSchema } from './record-schema.ts';
import { recordWrites } from './record-writes.ts';
import {
  CHUNK_INDEXES,
  CHUNK_OVERHEAD_BYTES,
  DEFAULT_RECORD_BYTES,
  FILE_RECORDS_NAMESPACE,
  KEPT_PATH,
  PART_INDEXES,
  RECORD_LIMITS,
  UPLOAD_INDEXES,
} from './constants.ts';
import type { RecordsChunkStore, RecordsChunkStoreOptions } from './types.ts';
import { uploadValue } from './upload-value.ts';

/** The order of the expired uploads: the expiry; the record layer ends it with the upload id. */
const EXPIRY_ORDER = [{ path: 'expiresAtMs', direction: 'asc' }] as const;
/** The order of the chunk records of an upload: the index `upload`, then the record key. */
const LINK_ORDER = [{ path: 'startBytes', direction: 'asc' }] as const;
/** What is read of a chunk record for its link: everything but the bytes. */
const LINK_PATHS = ['startBytes', 'sizeBytes', 'nonce', 'prevNonce'];

/**
 * An upload is a record of `uploads` (keyed by its id), each chunk a record of `chunks` with its
 * bytes as base64, each part kept in the target bucket a record of `parts`. A chunk is written
 * first under a key of its own (the upload id, its start and a random nonce, with the nonce of the
 * chunk before it), then the upload moves its offset at the revision read: of two calls at the
 * same offset one wins, and the loser's chunk is removed (or left for `finish` and `remove`,
 * which drop every chunk of the upload). `chunks` follows the nonces back from the upload's last
 * one, so a chunk of a loser is never read. Times come from the store's clock (`now()`).
 */
class RecordsChunkStoreImpl implements RecordsChunkStore {
  readonly name: string;
  readonly uploadRecords: RecordCollection;
  readonly chunkRecords: RecordCollection;
  readonly partRecords: RecordCollection;
  private readonly _shouldCreateCollections: boolean;
  private readonly _maxChunkBytes: number | undefined;

  constructor(options: RecordsChunkStoreOptions) {
    const store = options.store ?? 'main';
    const max = options.maxChunkBytes;
    if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
      throw new DeveloperError(
        'leyyo.file.chunked.records.invalid-chunk-size',
        'maxChunkBytes of the records store of chunked uploads must be a whole number from 1',
        {
          given: max,
          hint: 'A chunk is kept in one record, as base64; its size is in bytes.',
          fix: 'Give a whole number of bytes, or leave maxChunkBytes out for the size that fits the store.',
        },
      );
    }
    this._maxChunkBytes = max;
    this.name = `records:${store}`;
    this._shouldCreateCollections = options.shouldCreateCollections ?? false;
    const base = {
      namespace: FILE_RECORDS_NAMESPACE,
      store,
      ...(options.clockRefreshMs === undefined ? {} : { clockRefreshMs: options.clockRefreshMs }),
    };
    this.uploadRecords = RecordCollection.define({
      ...base,
      name: 'uploads',
      indexes: UPLOAD_INDEXES,
      ttl: KEPT_PATH,
    });
    this.chunkRecords = RecordCollection.define({
      ...base,
      name: 'upload_chunks',
      indexes: CHUNK_INDEXES,
    });
    this.partRecords = RecordCollection.define({
      ...base,
      name: 'upload_parts',
      indexes: PART_INDEXES,
    });
  }

  get maxChunkBytes(): number {
    if (this._maxChunkBytes !== undefined) {
      return this._maxChunkBytes;
    }
    const limit = RECORD_LIMITS[this.uploadRecords.store.tech] ?? DEFAULT_RECORD_BYTES;
    // Base64 takes 4 bytes for 3; kept to whole KiB.
    return Math.floor(((limit - CHUNK_OVERHEAD_BYTES) * 3) / 4 / 1024) * 1024;
  }

  /**
   * Finds the record store and checks that it gives a clock and `expire` (the TTL of the done
   * uploads); with `shouldCreateCollections`, creates the collections first. `start()` of each
   * collection makes it where `schemaSteps.isOnStart()` of `@leyyo/core` says so (development and
   * test) and checks that it and its indexes exist, so in staging and production the start stops
   * until `leyyo run core.schema` made them.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability`.
   */
  async open(): Promise<void> {
    // The schema first: the start checks that the collections and their indexes exist.
    if (this._shouldCreateCollections) {
      await this.applySchema();
    }
    await this.uploadRecords.start();
    await this.chunkRecords.start();
    await this.partRecords.start();
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve(
      recordSchema.plan([
        {
          records: this.uploadRecords,
          indexes: [...UPLOAD_INDEXES, { name: 'ttl', fields: [KEPT_PATH] }],
        },
        { records: this.chunkRecords, indexes: CHUNK_INDEXES },
        { records: this.partRecords, indexes: PART_INDEXES },
      ]),
    );
  }

  /** Runs `ensure` of each collection; the record layer runs it again after a race of pods. */
  async applySchema(): Promise<void> {
    for (const records of [this.uploadRecords, this.chunkRecords, this.partRecords]) {
      await records.ensure();
    }
  }

  now(): Promise<number> {
    return this.uploadRecords.now();
  }

  purge(): Promise<number> {
    return this.uploadRecords.expire();
  }

  /**
   * Inserts the upload.
   * @throws {RecordConflictError} When its id is taken (never for a random id of 192 bits).
   */
  async create(record: ChunkedUploadRecord): Promise<void> {
    const inserted = await recordWrites.insert(
      this.uploadRecords,
      record.id,
      uploadValue.of(record),
    );
    if (!inserted.isInserted) {
      throw new RecordConflictError({ key: record.id, collection: this.uploadRecords.table });
    }
  }

  async find(id: string): Promise<ChunkedUploadRecord | undefined> {
    const found = await this.uploadRecords.get(id);
    return found === undefined ? undefined : uploadValue.recordOf(found.value);
  }

  /** Counts with the record layer's `count` on the index `caller`. */
  countActive(callerKey: string, nowMs: number): Promise<number> {
    return this.uploadRecords.count([
      { path: 'callerKey', op: 'eq', values: [callerKey] },
      { path: 'state', op: 'eq', values: ['uploading'] },
      { path: 'expiresAtMs', op: 'gt', values: [nowMs] },
    ]);
  }

  async append(id: string, write: ChunkWrite): Promise<boolean> {
    const found = await this.uploadRecords.get(id);
    if (found?.value['state'] !== 'uploading' || found.value['offsetBytes'] !== write.startBytes) {
      return false;
    }
    const nonce = randomBytes(12).toString('base64url');
    const prevNonce = uploadValue.textOf(found.value['lastNonce']);
    const key = this._chunkKeyOf(id, write.startBytes, nonce);
    const inserted = await recordWrites.insert(this.chunkRecords, key, {
      uploadId: id,
      startBytes: write.startBytes,
      sizeBytes: write.bytes.length,
      nonce,
      ...(prevNonce === undefined ? {} : { prevNonce }),
      data: Buffer.from(write.bytes).toString('base64'),
    });
    if (!inserted.isInserted) {
      return false;
    }
    try {
      await this.uploadRecords.update(
        id,
        {
          ...found.value,
          offsetBytes: write.startBytes + write.bytes.length,
          expiresAtMs: write.expiresAtMs,
          lastStartBytes: write.chunkStartBytes ?? write.startBytes,
          lastDigest: write.digest,
          lastNonce: nonce,
        },
        found.revision,
      );
      return true;
    } catch (e) {
      if (!(e instanceof ConflictError)) {
        throw e;
      }
      // Another call won the offset: this chunk is not of the upload's chain.
      await recordWrites.removeQuietly(this.chunkRecords, inserted.record);
      return false;
    }
  }

  async claim(id: string, nowMs: number, untilMs: number, claim?: string): Promise<boolean> {
    const found = await this.uploadRecords.get(id);
    if (found === undefined) {
      return false;
    }
    const value = found.value;
    const claimedUntil = uploadValue.numberOf(value['claimedUntilMs']);
    const isFree =
      value['state'] === 'uploading' ||
      (value['state'] === 'completing' && (claimedUntil === undefined || claimedUntil <= nowMs));
    if (value['offsetBytes'] !== value['lengthBytes'] || !isFree) {
      return false;
    }
    try {
      await this.uploadRecords.update(
        id,
        { ...value, state: 'completing', claimedUntilMs: untilMs, completionClaim: claim ?? '' },
        found.revision,
      );
      return true;
    } catch (e) {
      if (e instanceof ConflictError) {
        return false;
      }
      throw e;
    }
  }

  /** An `update` at the revision read while the same claim is recorded. */
  renewClaim(id: string, claim: string, untilMs: number): Promise<boolean> {
    return recordWrites.change(this.uploadRecords, id, (value) =>
      value['state'] === 'completing' && value['completionClaim'] === claim
        ? { ...value, claimedUntilMs: untilMs }
        : undefined,
    );
  }

  async settleCompletion(id: string, claim: string, outcome: ChunkCompletion): Promise<boolean> {
    const owns = (value: StoreValue): boolean =>
      value['state'] === 'completing' && value['completionClaim'] === claim;
    if (outcome.kind === 'discard') {
      if (!(await recordWrites.remove(this.uploadRecords, id, owns))) {
        return false;
      }
    } else {
      const updated = await recordWrites.change(this.uploadRecords, id, (value) => {
        if (!owns(value)) {
          return undefined;
        }
        if (outcome.kind === 'finish') {
          return this._completed(value, outcome.expiresAtMs, outcome.answer);
        }
        const next: StoreValue = { ...value, state: 'uploading' };
        delete next['claimedUntilMs'];
        delete next['completionClaim'];
        return next;
      });
      if (!updated || outcome.kind === 'release') {
        return updated;
      }
    }
    await this._dropChunks(id);
    await keptParts.drop(this.partRecords, id);
    return true;
  }

  async release(id: string): Promise<void> {
    await recordWrites.change(this.uploadRecords, id, (value) => {
      const next: StoreValue = { ...value, state: 'uploading' };
      delete next['claimedUntilMs'];
      delete next['completionClaim'];
      return next;
    });
  }

  async finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void> {
    await recordWrites.change(this.uploadRecords, id, (value) =>
      this._completed(value, expiresAtMs, answer),
    );
    await this._dropChunks(id);
    await keptParts.drop(this.partRecords, id);
  }

  private _completed(
    value: StoreValue,
    expiresAtMs: number,
    answer?: ChunkedUploadAnswer,
  ): StoreValue {
    const next: StoreValue = {
      ...value,
      state: 'done',
      expiresAtMs,
      [KEPT_PATH]: expiresAtMs,
    };
    // The chunks go with the completion: a done upload has no chain to read.
    delete next['claimedUntilMs'];
    delete next['completionClaim'];
    delete next['lastNonce'];
    delete next['lastPart'];
    delete next['answer'];
    if (answer !== undefined) {
      next['answer'] = JSON.stringify(answer);
    }
    return next;
  }

  /**
   * The chunks of the upload's chain, one record at a time: the links (without the bytes) are
   * read first and followed back from the upload's last nonce, down to the chunk `fromBytes`
   * falls in (the chunks before it may be dropped by `keepPart`), which is cut at it.
   * @yields {Uint8Array} A chunk.
   * @throws {StoreMissingError} when a chunk of the chain is gone.
   */
  async *chunks(id: string, fromBytes = 0): AsyncIterable<Uint8Array> {
    const found = await this.uploadRecords.get(id);
    const last = uploadValue.textOf(found?.value['lastNonce']);
    if (last === undefined) {
      return;
    }
    const chain = chunkChain.of(
      { collection: this.chunkRecords.table, id },
      await this._linksOf(id),
      last,
      fromBytes,
    );
    let expected = chain[0]?.startBytes ?? 0;
    for (const link of chain) {
      const chunk = await this.chunkRecords.get(link.key);
      const data = chunk?.value['data'];
      if (link.startBytes !== expected || typeof data !== 'string') {
        throw new StoreMissingError({ collection: this.chunkRecords.table, key: link.key });
      }
      expected += link.sizeBytes;
      const skip = Math.max(0, fromBytes - link.startBytes);
      if (skip < link.sizeBytes) {
        const bytes = new Uint8Array(Buffer.from(data, 'base64'));
        yield skip > 0 ? bytes.subarray(skip) : bytes;
      }
    }
  }

  /** Writes the part (an insert, or a write at the revision read), then drops the chunks it covers. */
  async keepPart(id: string, part: ChunkPart): Promise<void> {
    if ((await this.uploadRecords.get(id)) === undefined) {
      return;
    }
    await keptParts.keep(this.partRecords, id, part);
    await this._dropCovered(id, part.endBytes);
  }

  /**
   * One write of the upload's record moves the offset and keeps the part (its field `lastPart`), so
   * neither is ever there without the other and a call that lost touches no part of the winner. The
   * part before it gets its record of `parts` first; writing that one again changes nothing.
   */
  async appendPart(id: string, write: ChunkPartWrite): Promise<boolean> {
    const found = await this.uploadRecords.get(id);
    if (found?.value['state'] !== 'uploading' || found.value['offsetBytes'] !== write.startBytes) {
      return false;
    }
    const before = uploadValue.partOf(found.value['lastPart']);
    if (before !== undefined) {
      await keptParts.keep(this.partRecords, id, before);
    }
    const next: StoreValue = {
      ...found.value,
      offsetBytes: write.part.endBytes,
      expiresAtMs: write.expiresAtMs,
      lastStartBytes: write.chunkStartBytes,
      lastDigest: write.digest,
      lastPart: JSON.stringify(write.part),
    };
    // The part covers every chunk: the next one starts a chain of its own.
    delete next['lastNonce'];
    try {
      await this.uploadRecords.update(id, next, found.revision);
    } catch (e) {
      if (!(e instanceof ConflictError)) {
        throw e;
      }
      const now = await this.uploadRecords.get(id);
      if (before !== undefined && (now === undefined || now.value['state'] === 'done')) {
        // The upload ended meanwhile, its parts dropped: the one written above goes too.
        await keptParts.drop(this.partRecords, id);
      }
      return false;
    }
    if (found.value['lastNonce'] !== undefined) {
      await this._dropCovered(id, write.part.endBytes);
    }
    return true;
  }

  /**
   * The kept parts, read on the index `upload` in batches of the layer's largest query, and the
   * last one of `appendPart`, which is on the upload's record. That record is read first: a part
   * it held is found in the query when another one took its place meanwhile.
   */
  async parts(id: string): Promise<readonly ChunkPart[]> {
    const last = uploadValue.partOf((await this.uploadRecords.get(id))?.value['lastPart']);
    const parts = await keptParts.list(this.partRecords, id);
    if (last === undefined || parts.some((p) => p.partNumber === last.partNumber)) {
      return parts;
    }
    return [...parts, last].sort((a, b) => a.partNumber - b.partNumber);
  }

  markAssembled(id: string, claim?: string): Promise<boolean> {
    return recordWrites.change(this.uploadRecords, id, (value) => {
      if (
        claim !== undefined &&
        (value['state'] !== 'completing' || value['completionClaim'] !== claim)
      ) {
        return undefined;
      }
      const multipart = uploadValue.multipartOf(value['multipart']);
      return multipart === undefined
        ? undefined
        : { ...value, multipart: JSON.stringify({ ...multipart, isAssembled: true }) };
    });
  }

  async remove(id: string): Promise<void> {
    await this._dropChunks(id);
    await keptParts.drop(this.partRecords, id);
    await recordWrites.remove(this.uploadRecords, id);
  }

  async removeInactive(
    id: string,
    nowMs: number,
    expiredOnly = false,
  ): Promise<ChunkedUploadRecord | undefined> {
    let candidate: ChunkedUploadRecord | undefined;
    const removed = await recordWrites.remove(this.uploadRecords, id, (value) => {
      candidate = uploadValue.recordOf(value);
      return canRemoveUpload(candidate, nowMs, expiredOnly);
    });
    if (!removed) {
      return undefined;
    }
    await this._dropChunks(id);
    await keptParts.drop(this.partRecords, id);
    return candidate;
  }

  /**
   * The uploads still `uploading` or `completing` whose expiry is at or before `nowMs`, on the
   * index `expiry`; the `done` ones go by `purge`, without the uploader. The pages are ordered by
   * the expiry; the record layer ends that order with the record key, so uploads that expire at
   * once keep one place (file-t208).
   *
   * A completing upload counts once its claim ran out (`canRemoveUpload`, as `removeInactive`
   * checks); the claim is no index field, so the claimed ones are read and passed, a page at a
   * time. A page goes on after the place of the last upload read (`after` of the record layer: its
   * expiry, then its id), never at an offset: an upload another pod finishes meanwhile pulls no
   * later one past the loop, however many uploads expire in one millisecond (file-t265, file-t266).
   */
  async expired(nowMs: number, limit: number): Promise<readonly string[]> {
    const size = Math.min(Math.max(1, limit), RECORD_MAX_LIMIT);
    const query = (state: string, after?: StoreAfter) =>
      this.uploadRecords.find({
        where: [
          { path: 'state', op: 'eq', values: [state] },
          { path: 'expiresAtMs', op: 'lte', values: [nowMs] },
        ],
        orderBy: EXPIRY_ORDER,
        limit: size,
        ...(after === undefined ? {} : { after }),
      });
    const found = [...(await query('uploading'))];
    let removable = 0;
    let after: StoreAfter | undefined;
    while (removable < size) {
      const page = await query('completing', after);
      for (const r of page) {
        if (removable < size && canRemoveUpload(uploadValue.recordOf(r.value), nowMs, true)) {
          found.push(r);
          removable++;
        }
      }
      const last = page.at(-1);
      if (last === undefined || page.length < size) {
        break;
      }
      after = storeMatcher.position(last, EXPIRY_ORDER);
    }
    return found
      .sort((a, b) => Number(a.value['expiresAtMs']) - Number(b.value['expiresAtMs']))
      .slice(0, size)
      .map((r) => r.key);
  }

  /**
   * The links of every chunk record of an upload, its losers' included, by start, without the
   * bytes: the layer's `find` with `select` in the order of the index `upload`, a page at a time,
   * each after the place of the last link read (`after` of the record layer: its start, then its
   * key), so a chunk record removed meanwhile (a loser, a chunk a kept part covers) moves no
   * other out of the pages (file-t267); chunks have no TTL. The order costs no sort where the
   * database reads the page from the index; where MySQL sorts the whole rows instead and runs
   * out of sort memory on chunks of a mebibyte, the record layer reads the page in two steps
   * (`@leyyo/record` 0.1.18, file-t268).
   */
  private async _linksOf(id: string): Promise<ChunkLink[]> {
    const found: SystemRecord[] = [];
    let after: StoreAfter | undefined;
    for (;;) {
      const page = await this.chunkRecords.find({
        where: [{ path: 'uploadId', op: 'eq', values: [id] }],
        select: LINK_PATHS,
        orderBy: LINK_ORDER,
        limit: RECORD_MAX_LIMIT,
        ...(after === undefined ? {} : { after }),
      });
      found.push(...page);
      const last = page.at(-1);
      if (last === undefined || page.length < RECORD_MAX_LIMIT) {
        return chunkChain.linksOf(found);
      }
      after = storeMatcher.position(last, LINK_ORDER);
    }
  }

  /** Removes the chunk records that end at or before `endBytes`: a kept part has their bytes. */
  private async _dropCovered(id: string, endBytes: number): Promise<void> {
    for (const link of await this._linksOf(id)) {
      if (link.startBytes + link.sizeBytes <= endBytes) {
        await recordWrites.removeQuietly(this.chunkRecords, { key: link.key });
      }
    }
  }

  /** Removes every chunk record of an upload; one that is gone already is fine. */
  private async _dropChunks(id: string): Promise<void> {
    for (const link of await this._linksOf(id)) {
      await recordWrites.removeQuietly(this.chunkRecords, { key: link.key });
    }
  }

  /** The key of a chunk record: the upload id, its start (padded, so keys sort) and its nonce. */
  private _chunkKeyOf(id: string, startBytes: number, nonce: string): string {
    return `${id}.${String(startBytes).padStart(16, '0')}.${nonce}`;
  }
}

/**
 * A new store of chunked uploads on the system records of a record store; `ChunkedRecords.attach()`
 * makes it, tests call it directly.
 * @throws {DeveloperError} `leyyo.file.chunked.records.invalid-chunk-size` for a wrong
 * `maxChunkBytes`; `leyyo.record.invalid-name` for a configured table prefix that makes
 * a name too long (at the first use).
 */
export function recordsChunkStore(options: RecordsChunkStoreOptions = {}): RecordsChunkStore {
  return new RecordsChunkStoreImpl(options);
}
