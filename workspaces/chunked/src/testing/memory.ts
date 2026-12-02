import { DeveloperError } from '@leyyo/core';
import type {
  ChunkPart,
  ChunkStore,
  ChunkWrite,
  ChunkedUploadAnswer,
  ChunkedUploadRecord,
} from '../store.ts';

/** The largest chunk of the memory store: 64 MiB. */
const MAX_CHUNK_BYTES = 67_108_864;

/** The most uploads a memory store keeps. */
const MAX_UPLOADS = 10_000;

/** An upload of the memory store with its chunks by their start. */
interface Entry {
  record: ChunkedUploadRecord;
  readonly chunks: Map<number, Uint8Array>;
  /** The kept parts of the target bucket, by their numbers. */
  readonly parts: Map<number, ChunkPart>;
}

/**
 * The uploads of one process, in memory: for tests only, since the next chunk of an upload may
 * reach another pod. It keeps at most 10,000 uploads and refuses more.
 */
class MemoryChunkStore implements ChunkStore {
  readonly name = 'memory';
  readonly maxChunkBytes = MAX_CHUNK_BYTES;
  private readonly _entries = new Map<string, Entry>();

  open(): Promise<void> {
    return Promise.resolve();
  }

  create(record: ChunkedUploadRecord): Promise<void> {
    if (this._entries.size >= MAX_UPLOADS) {
      throw new DeveloperError(
        'leyyo.file.chunked.memory-full',
        'The memory chunk store keeps at most 10,000 uploads',
        { fix: 'Use a store of a database (recordsChunkStore) outside tests.' },
      );
    }
    this._entries.set(record.id, { record: { ...record }, chunks: new Map(), parts: new Map() });
    return Promise.resolve();
  }

  find(id: string): Promise<ChunkedUploadRecord | undefined> {
    const entry = this._entries.get(id);
    return Promise.resolve(entry === undefined ? undefined : { ...entry.record });
  }

  countActive(callerKey: string, nowMs: number): Promise<number> {
    let count = 0;
    for (const { record } of this._entries.values()) {
      if (
        record.callerKey === callerKey &&
        record.state === 'uploading' &&
        record.expiresAtMs > nowMs
      ) {
        count++;
      }
    }
    return Promise.resolve(count);
  }

  append(id: string, write: ChunkWrite): Promise<boolean> {
    const entry = this._entries.get(id);
    if (entry?.record.state !== 'uploading' || entry.record.offsetBytes !== write.startBytes) {
      return Promise.resolve(false);
    }
    entry.chunks.set(write.startBytes, new Uint8Array(write.bytes));
    entry.record = {
      ...entry.record,
      offsetBytes: write.startBytes + write.bytes.length,
      expiresAtMs: write.expiresAtMs,
      lastStartBytes: write.startBytes,
      lastDigest: write.digest,
    };
    return Promise.resolve(true);
  }

  claim(id: string, nowMs: number, untilMs: number): Promise<boolean> {
    const entry = this._entries.get(id);
    const record = entry?.record;
    if (
      entry === undefined ||
      record === undefined ||
      record.offsetBytes !== record.lengthBytes ||
      !(
        record.state === 'uploading' ||
        (record.state === 'completing' && (record.claimedUntilMs ?? 0) <= nowMs)
      )
    ) {
      return Promise.resolve(false);
    }
    entry.record = { ...record, state: 'completing', claimedUntilMs: untilMs };
    return Promise.resolve(true);
  }

  release(id: string): Promise<void> {
    const entry = this._entries.get(id);
    if (entry !== undefined) {
      entry.record = { ...entry.record, state: 'uploading', claimedUntilMs: undefined };
    }
    return Promise.resolve();
  }

  finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void> {
    const entry = this._entries.get(id);
    if (entry !== undefined) {
      entry.chunks.clear();
      entry.parts.clear();
      entry.record = {
        ...entry.record,
        state: 'done',
        claimedUntilMs: undefined,
        expiresAtMs,
        answer: answer === undefined ? undefined : { ...answer, headers: { ...answer.headers } },
      };
    }
    return Promise.resolve();
  }

  /**
   * The chunks in the order of their starts, from `fromBytes` on.
   * @yields {Uint8Array} A chunk.
   */
  async *chunks(id: string, fromBytes = 0): AsyncIterable<Uint8Array> {
    const entry = this._entries.get(id);
    if (entry === undefined) {
      return;
    }
    const starts = [...entry.chunks.keys()].sort((a, b) => a - b);
    for (const start of starts) {
      const chunk = entry.chunks.get(start);
      if (chunk !== undefined && start + chunk.length > fromBytes) {
        await Promise.resolve();
        yield start < fromBytes ? chunk.subarray(fromBytes - start) : chunk;
      }
    }
  }

  keepPart(id: string, part: ChunkPart): Promise<void> {
    const entry = this._entries.get(id);
    if (entry !== undefined) {
      entry.parts.set(part.partNumber, { ...part });
      for (const [start, chunk] of entry.chunks) {
        if (start + chunk.length <= part.endBytes) {
          entry.chunks.delete(start);
        }
      }
    }
    return Promise.resolve();
  }

  parts(id: string): Promise<readonly ChunkPart[]> {
    const entry = this._entries.get(id);
    const parts = entry === undefined ? [] : [...entry.parts.values()];
    return Promise.resolve(
      parts.sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ ...p })),
    );
  }

  markAssembled(id: string): Promise<void> {
    const entry = this._entries.get(id);
    const multipart = entry?.record.multipart;
    if (entry !== undefined && multipart !== undefined) {
      entry.record = { ...entry.record, multipart: { ...multipart, isAssembled: true } };
    }
    return Promise.resolve();
  }

  remove(id: string): Promise<void> {
    this._entries.delete(id);
    return Promise.resolve();
  }

  expired(nowMs: number, limit: number): Promise<readonly string[]> {
    const ids: string[] = [];
    for (const { record } of this._entries.values()) {
      if (ids.length >= limit) {
        break;
      }
      if (record.expiresAtMs <= nowMs) {
        ids.push(record.id);
      }
    }
    return Promise.resolve(ids);
  }
}

/** A new memory store of chunked uploads, for tests: `.store(memoryChunkStore())`. */
export function memoryChunkStore(): ChunkStore {
  return new MemoryChunkStore();
}
