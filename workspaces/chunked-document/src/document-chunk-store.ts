import { randomBytes } from 'node:crypto';
import { container, DeveloperError, Token } from '@leyyo/core';
import {
  DocumentBase,
  DocumentChangedError,
  DocumentMissingError,
  documents,
  type DocumentCollection,
} from '@leyyo/document';
import type {
  ChunkPart,
  ChunkStore,
  ChunkWrite,
  ChunkedUploadAnswer,
  ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { uploadDocument } from './upload-document.ts';

/** Options of `documentChunkStore`. */
export interface DocumentChunkStoreOptions {
  /**
   * Creates the collections and their indexes whenever the store opens (`ensureCollection`,
   * `ensureIndex`); without it they must exist, or the store must make them on the first write.
   */
  readonly shouldCreateCollections?: boolean;
  /**
   * The largest chunk kept in one document. By default it is what fits the store's largest
   * document as base64 (`DOCUMENT_LIMITS`), with room for the other fields.
   */
  readonly maxChunkBytes?: number;
}

/** A document store, given by its name in `documents`, a DI token or the object itself (`prv.6.3`). */
export type DocumentRef = string | Token<DocumentBase> | DocumentBase;

/** The collection of the uploads, one document per upload, keyed by its id. */
const UPLOADS = 'chunked_uploads';
/** The collection of the chunks, one document per chunk. */
const PARTS = 'chunked_upload_parts';
/** The collection of the parts kept in the target bucket (native parts), one document per part. */
const BUCKET_PARTS = 'chunked_upload_bucket_parts';

/** The largest document of a store, by its `tech`, in bytes. */
const DOCUMENT_LIMITS: Readonly<Record<string, number>> = {
  couchbase: 20_000_000,
  mongodb: 16_777_216,
  cosmos: 2_097_152,
  firestore: 1_048_576,
  dynamodb: 409_600,
  memory: 16_777_216,
};

/** The largest document of a store the table does not know. */
const DEFAULT_DOCUMENT_BYTES = 409_600;

/** What a chunk document holds besides its bytes, at most. */
const PART_OVERHEAD_BYTES = 4096;

/** What `chunks` reads of a chunk document first, to find the chain of the winning writes. */
interface PartLink {
  readonly key: string;
  readonly startBytes: number;
  readonly sizeBytes: number;
  readonly nonce: string;
  readonly prevNonce?: string | undefined;
}

/**
 * The store of chunked uploads on a document store of `@leyyo/document`: an upload is a document
 * of `chunked_uploads` (keyed by its id), each chunk a document of `chunked_upload_parts` with its
 * bytes as base64, each part kept in the target bucket (native parts) a document of
 * `chunked_upload_bucket_parts`. A chunk is written first under a key of its own (the upload id, its start and
 * a random nonce, with the nonce of the chunk before it), then the upload moves its offset with
 * its CAS: of two calls at the same offset one wins, and the loser's chunk is removed (or left
 * for `finish` and `remove`, which drop every chunk of the upload). `chunks` follows the nonces
 * back from the upload's last one, so a chunk of a loser is never read. No transaction is needed,
 * so every driver runs it.
 */
class DocumentChunkStore implements ChunkStore {
  private readonly _ref: DocumentRef;
  private readonly _shouldCreate: boolean;
  private readonly _maxChunkBytes: number | undefined;
  private _store: DocumentBase | undefined;

  constructor(ref: DocumentRef, options: DocumentChunkStoreOptions) {
    this._ref = ref;
    this._shouldCreate = options.shouldCreateCollections ?? false;
    const max = options.maxChunkBytes;
    if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
      throw new DeveloperError(
        'leyyo.file.chunked.document.invalid-chunk-size',
        'maxChunkBytes of the document store of chunked uploads must be a whole number from 1',
        {
          given: max,
          hint: 'A chunk is kept in one document, as base64; its size is in bytes.',
          fix: 'Give a whole number of bytes, or leave maxChunkBytes out for the size that fits the store.',
        },
      );
    }
    this._maxChunkBytes = max;
  }

  get name(): string {
    const ref = this._ref;
    const named = typeof ref === 'string' ? ref : ref instanceof DocumentBase ? ref.name : '?';
    return `document:${this._store?.name ?? named}`;
  }

  get maxChunkBytes(): number {
    if (this._maxChunkBytes !== undefined) {
      return this._maxChunkBytes;
    }
    const limit = DOCUMENT_LIMITS[this._resolve().tech] ?? DEFAULT_DOCUMENT_BYTES;
    // Base64 takes 4 bytes for 3; kept to whole KiB.
    return Math.floor(((limit - PART_OVERHEAD_BYTES) * 3) / 4 / 1024) * 1024;
  }

  /**
   * Resolves the store; with `shouldCreateCollections` creates the collections and indexes.
   * @throws {DeveloperError} `leyyo.file.chunked.document.not-found`, `.wrong-kind`.
   */
  async open(): Promise<void> {
    this._resolve();
    if (!this._shouldCreate) {
      return;
    }
    const uploads = this._uploads();
    const parts = this._parts();
    const bucketParts = this._bucketParts();
    await uploads.ensureCollection();
    await parts.ensureCollection();
    await bucketParts.ensureCollection();
    await uploads.ensureIndex({
      name: 'ix_chunked_uploads_caller',
      fields: ['callerKey', 'state'],
    });
    await uploads.ensureIndex({ name: 'ix_chunked_uploads_expires', fields: ['expiresAtMs'] });
    await parts.ensureIndex({
      name: 'ix_chunked_upload_parts_upload',
      fields: ['uploadId', 'startBytes'],
    });
    await bucketParts.ensureIndex({
      name: 'ix_chunked_upload_bucket_parts_upload',
      fields: ['uploadId', 'partNumber'],
    });
  }

  async create(record: ChunkedUploadRecord): Promise<void> {
    await this._uploads().insert(record.id, uploadDocument.valueOf(record));
  }

  async find(id: string): Promise<ChunkedUploadRecord | undefined> {
    const found = await this._uploads().get(id);
    return found === undefined ? undefined : uploadDocument.recordOf(found.value);
  }

  countActive(callerKey: string, nowMs: number): Promise<number> {
    return this._uploads().count([
      { path: 'callerKey', op: 'eq', values: [callerKey] },
      { path: 'state', op: 'eq', values: ['uploading'] },
      { path: 'expiresAtMs', op: 'gt', values: [nowMs] },
    ]);
  }

  async append(id: string, write: ChunkWrite): Promise<boolean> {
    const uploads = this._uploads();
    const found = await uploads.get(id);
    if (found?.value['state'] !== 'uploading' || found.value['offsetBytes'] !== write.startBytes) {
      return false;
    }
    const nonce = randomBytes(12).toString('base64url');
    const prevNonce = uploadDocument.textOf(found.value['lastNonce']);
    const key = this._partKeyOf(id, write.startBytes, nonce);
    const partCas = await this._parts().insert(key, {
      uploadId: id,
      startBytes: write.startBytes,
      sizeBytes: write.bytes.length,
      nonce,
      ...(prevNonce === undefined ? {} : { prevNonce }),
      data: Buffer.from(write.bytes).toString('base64'),
    });
    try {
      await uploads.patch(
        id,
        {
          set: {
            offsetBytes: write.startBytes + write.bytes.length,
            expiresAtMs: write.expiresAtMs,
            lastStartBytes: write.startBytes,
            lastDigest: write.digest,
            lastNonce: nonce,
          },
        },
        found.cas === undefined ? {} : { cas: found.cas },
      );
      return true;
    } catch (e) {
      if (!(e instanceof DocumentChangedError || e instanceof DocumentMissingError)) {
        throw e;
      }
      // Another call won the offset: this chunk is not of the upload's chain.
      await this._removeQuietly(this._parts(), key, partCas);
      return false;
    }
  }

  async claim(id: string, nowMs: number, untilMs: number): Promise<boolean> {
    const uploads = this._uploads();
    const found = await uploads.get(id);
    if (found === undefined) {
      return false;
    }
    const value = found.value;
    const claimedUntil = uploadDocument.numberOf(value['claimedUntilMs']);
    const isFree =
      value['state'] === 'uploading' ||
      (value['state'] === 'completing' && (claimedUntil === undefined || claimedUntil <= nowMs));
    if (value['offsetBytes'] !== value['lengthBytes'] || !isFree) {
      return false;
    }
    try {
      await uploads.patch(
        id,
        { set: { state: 'completing', claimedUntilMs: untilMs } },
        found.cas === undefined ? {} : { cas: found.cas },
      );
      return true;
    } catch (e) {
      if (e instanceof DocumentChangedError || e instanceof DocumentMissingError) {
        return false;
      }
      throw e;
    }
  }

  async release(id: string): Promise<void> {
    await this._patchQuietly(id, { set: { state: 'uploading' }, unset: ['claimedUntilMs'] });
  }

  async finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void> {
    await this._patchQuietly(id, {
      set: {
        state: 'done',
        expiresAtMs,
        ...(answer === undefined ? {} : { answer: JSON.stringify(answer) }),
      },
      unset: ['claimedUntilMs', ...(answer === undefined ? ['answer'] : [])],
    });
    await this._dropParts(id);
    await this._dropBucketParts(id);
  }

  /**
   * The chunks of the upload's chain, one document at a time: the links (without the bytes) are
   * read first and followed back from the upload's last nonce, down to the chunk `fromBytes`
   * falls in (the chunks before it may be dropped by `keepPart`), which is cut at it.
   * @yields {Uint8Array} A chunk.
   * @throws {DocumentMissingError} when a chunk of the chain is gone.
   */
  async *chunks(id: string, fromBytes = 0): AsyncIterable<Uint8Array> {
    const found = await this._uploads().get(id);
    const last = uploadDocument.textOf(found?.value['lastNonce']);
    if (last === undefined) {
      return;
    }
    const links = await this._linksOf(id);
    const byNonce = new Map(links.map((l) => [l.nonce, l]));
    const chain: PartLink[] = [];
    let nonce: string | undefined = last;
    while (nonce !== undefined) {
      const link = byNonce.get(nonce);
      if (link === undefined) {
        throw new DocumentMissingError({ collection: PARTS, key: `${id}.${nonce}` });
      }
      chain.push(link);
      nonce = link.startBytes <= fromBytes ? undefined : link.prevNonce;
    }
    chain.reverse();
    let expected = chain[0]?.startBytes ?? 0;
    if (expected > fromBytes) {
      throw new DocumentMissingError({ collection: PARTS, key: `${id}.${String(fromBytes)}` });
    }
    for (const link of chain) {
      const part = await this._parts().get(link.key);
      const data = part?.value['data'];
      if (link.startBytes !== expected || typeof data !== 'string') {
        throw new DocumentMissingError({ collection: PARTS, key: link.key });
      }
      expected += link.sizeBytes;
      const skip = Math.max(0, fromBytes - link.startBytes);
      if (skip < link.sizeBytes) {
        const bytes = new Uint8Array(Buffer.from(data, 'base64'));
        yield skip > 0 ? bytes.subarray(skip) : bytes;
      }
    }
  }

  async keepPart(id: string, part: ChunkPart): Promise<void> {
    await this._bucketParts().upsert(`${id}.${String(part.partNumber).padStart(5, '0')}`, {
      uploadId: id,
      partNumber: part.partNumber,
      etag: part.etag,
      sizeBytes: part.sizeBytes,
      endBytes: part.endBytes,
    });
    const chunks = this._parts();
    for (const link of await this._linksOf(id)) {
      if (link.startBytes + link.sizeBytes <= part.endBytes) {
        await this._removeQuietly(chunks, link.key);
      }
    }
  }

  async parts(id: string): Promise<readonly ChunkPart[]> {
    const found = await this._bucketParts().find({
      where: [{ path: 'uploadId', op: 'eq', values: [id] }],
      orderBy: [{ path: 'partNumber', direction: 'asc' }],
    });
    const parts: ChunkPart[] = [];
    for (const { value } of found) {
      const partNumber = uploadDocument.numberOf(value['partNumber']);
      const etag = uploadDocument.textOf(value['etag']);
      const sizeBytes = uploadDocument.numberOf(value['sizeBytes']);
      const endBytes = uploadDocument.numberOf(value['endBytes']);
      if (
        partNumber !== undefined &&
        etag !== undefined &&
        sizeBytes !== undefined &&
        endBytes !== undefined
      ) {
        parts.push({ partNumber, etag, sizeBytes, endBytes });
      }
    }
    return parts;
  }

  async markAssembled(id: string): Promise<void> {
    const found = await this._uploads().get(id);
    const multipart = uploadDocument.multipartOf(found?.value['multipart']);
    if (multipart === undefined) {
      return;
    }
    await this._patchQuietly(id, {
      set: { multipart: JSON.stringify({ ...multipart, isAssembled: true }) },
      unset: [],
    });
  }

  async remove(id: string): Promise<void> {
    await this._dropParts(id);
    await this._dropBucketParts(id);
    const uploads = this._uploads();
    try {
      await uploads.remove(id);
    } catch (e) {
      if (!(e instanceof DocumentMissingError)) {
        throw e;
      }
    }
  }

  async expired(nowMs: number, limit: number): Promise<readonly string[]> {
    const found = await this._uploads().find({
      where: [{ path: 'expiresAtMs', op: 'lte', values: [nowMs] }],
      orderBy: [{ path: 'expiresAtMs', direction: 'asc' }],
      select: ['id'],
      limit,
    });
    return found.map((r) => r.key);
  }

  /** The links of every chunk document of an upload, its losers' included, by start. */
  private async _linksOf(id: string): Promise<PartLink[]> {
    const found = await this._parts().find({
      where: [{ path: 'uploadId', op: 'eq', values: [id] }],
      orderBy: [{ path: 'startBytes', direction: 'asc' }],
      select: ['startBytes', 'sizeBytes', 'nonce', 'prevNonce'],
    });
    const links: PartLink[] = [];
    for (const { key, value } of found) {
      const nonce = uploadDocument.textOf(value['nonce']);
      const startBytes = uploadDocument.numberOf(value['startBytes']);
      const sizeBytes = uploadDocument.numberOf(value['sizeBytes']);
      if (nonce !== undefined && startBytes !== undefined && sizeBytes !== undefined) {
        links.push({
          key,
          startBytes,
          sizeBytes,
          nonce,
          prevNonce: uploadDocument.textOf(value['prevNonce']),
        });
      }
    }
    return links;
  }

  /** Removes every chunk document of an upload; one that is gone already is fine. */
  private async _dropParts(id: string): Promise<void> {
    const parts = this._parts();
    for (const link of await this._linksOf(id)) {
      await this._removeQuietly(parts, link.key);
    }
  }

  /** Removes every kept part of an upload. */
  private async _dropBucketParts(id: string): Promise<void> {
    const parts = this._bucketParts();
    const found = await parts.find({
      where: [{ path: 'uploadId', op: 'eq', values: [id] }],
      select: ['partNumber'],
    });
    for (const { key } of found) {
      await this._removeQuietly(parts, key);
    }
  }

  /** Removes a document; one that is gone, or changed since `cas`, is left. */
  private async _removeQuietly(
    collection: DocumentCollection,
    key: string,
    cas?: string,
  ): Promise<void> {
    try {
      await collection.remove(key, cas === undefined ? {} : { cas });
    } catch (e) {
      if (!(e instanceof DocumentMissingError || e instanceof DocumentChangedError)) {
        throw e;
      }
    }
  }

  /** Patches an upload; one that is gone is fine (the sweep or a termination removed it). */
  private async _patchQuietly(
    id: string,
    patch: { set: Record<string, unknown>; unset: string[] },
  ): Promise<void> {
    try {
      await this._uploads().patch(id, patch);
    } catch (e) {
      if (!(e instanceof DocumentMissingError)) {
        throw e;
      }
    }
  }

  /** The key of a chunk document: the upload id, its start (padded, so keys sort) and its nonce. */
  private _partKeyOf(id: string, startBytes: number, nonce: string): string {
    return `${id}.${String(startBytes).padStart(16, '0')}.${nonce}`;
  }

  /** The collection of the uploads. */
  private _uploads(): DocumentCollection {
    return this._resolve().collection(UPLOADS);
  }

  /** The collection of the chunks. */
  private _parts(): DocumentCollection {
    return this._resolve().collection(PARTS);
  }

  /** The collection of the parts kept in the target bucket. */
  private _bucketParts(): DocumentCollection {
    return this._resolve().collection(BUCKET_PARTS);
  }

  /**
   * The store of the reference (`prv.6.3`), resolved once.
   * @throws {DeveloperError} `leyyo.file.chunked.document.not-found`, `.wrong-kind`.
   */
  private _resolve(): DocumentBase {
    if (this._store !== undefined) {
      return this._store;
    }
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = documents.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.file.chunked.document.not-found',
          `No document store is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of document stores (documents) when the store opens.',
            fix: `Create the store with the name "${ref}" (e.g. DocumentMongodb.named('${ref}').configure(...)), or pass the store itself.`,
          },
        );
      }
      this._store = found;
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!(value instanceof DocumentBase)) {
      throw new DeveloperError(
        'leyyo.file.chunked.document.wrong-kind',
        'The store of chunked uploads takes a document store',
        {
          given: typeof value,
          hint: 'documentChunkStore takes a store of @leyyo/document: its name in documents, its token or the object.',
          fix: "documentChunkStore('main'), or the store .attach() returned.",
        },
      );
    }
    this._store = value as DocumentBase;
    return this._store;
  }
}

/**
 * The store of chunked uploads on a document store, given by name, token or object (`prv.6.3`):
 * `ChunkedUploader.create().store(documentChunkStore('main', { shouldCreateCollections: true })).attach()`.
 * @throws {DeveloperError} `leyyo.file.chunked.document.invalid-chunk-size` for a wrong
 * `maxChunkBytes`.
 */
export function documentChunkStore(
  ref: DocumentRef,
  options: DocumentChunkStoreOptions = {},
): ChunkStore {
  return new DocumentChunkStore(ref, options);
}
