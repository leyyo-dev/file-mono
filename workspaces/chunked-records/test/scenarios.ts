import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { testMatch } from '@leyyo/core/testing';
import type { ChunkWrite, ChunkedUploadRecord } from '@leyyo/file-chunked';
import type { RecordsChunkStore } from '@leyyo/file-chunked-records';

let count = 0;
/** The chunks of the upload of big chunks, and the size of each. */
const BIG_CHUNKS = 40;
const BIG_CHUNK_BYTES = 1024 * 1024;

/** A new upload record of `lengthBytes`, uploading, expiring a minute after `nowMs`. */
export const recordOf = (
  nowMs: number,
  lengthBytes: number,
  overrides: Partial<ChunkedUploadRecord> = {},
): ChunkedUploadRecord => {
  count++;
  return {
    id: `up-${String(process.pid)}-${String(nowMs)}-${String(count)}`,
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'u-1',
    lengthBytes,
    offsetBytes: 0,
    metadata: { filename: 'a.txt', 'odd.key$': 'x' },
    state: 'uploading',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
    ...overrides,
  };
};

/** A chunk write of a text at `startBytes`. */
export const writeOf = (startBytes: number, text: string, expiresAtMs: number): ChunkWrite => {
  const bytes = new TextEncoder().encode(text);
  return {
    startBytes,
    bytes,
    digest: createHash('sha256').update(bytes).digest('hex'),
    expiresAtMs,
  };
};

/** The chunks of an upload as one text. */
export const textOf = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  let text = '';
  for await (const chunk of chunks) {
    text += new TextDecoder().decode(chunk);
  }
  return text;
};

/** How many chunk records an upload has, its losers' included. */
const chunkCount = (store: RecordsChunkStore, id: string): Promise<number> =>
  store.chunkRecords.collection.count([{ path: 'uploadId', op: 'eq', values: [id] }], {
    isConsistent: true,
  });

/** Two opened stores on one record store, as two pods of a service see it. */
type Pods = () => Promise<readonly [RecordsChunkStore, RecordsChunkStore]>;

/** The tests of a store that every record store runs, on two pods of one record store. */
export function sharedStoreScenarios(label: string, pods: Pods): void {
  describe(`records chunk store, shared (${label})`, () => {
    twoPodsTest(pods);
    lifecycleTest(pods);
    bigChunksTest(pods);
  });
}

/** Two pods appending to and completing one upload. */
function twoPodsTest(pods: Pods): void {
  test('[file-t159] two pods writing to one upload: of two chunks at one offset one wins and the other pod goes on after it; of two completions one claims, the other again once the claim ran out', async () => {
    const [a, b] = await pods();
    const now = await a.now();
    const record = recordOf(now, 12);
    await a.create(record);
    const won = await Promise.all([
      a.append(record.id, writeOf(0, 'aaaa', now + 60_000)),
      b.append(record.id, writeOf(0, 'bbbb', now + 60_000)),
    ]);
    assert.equal(won.filter(Boolean).length, 1);
    const winner = won[0] ? 'aaaa' : 'bbbb';
    // The loser's chunk is gone; the loser reads the offset and goes on after the winner.
    assert.equal(await b.append(record.id, writeOf(0, 'cccc', now + 60_000)), false);
    testMatch.like(await b.find(record.id), { offsetBytes: 4, lastStartBytes: 0 });
    assert.equal(await b.append(record.id, writeOf(4, 'dddd', now + 60_000)), true);
    assert.equal(await a.append(record.id, writeOf(8, 'eeee', now + 60_000)), true);
    assert.equal(await textOf(b.chunks(record.id)), `${winner}ddddeeee`);
    assert.equal(await textOf(a.chunks(record.id, 6)), 'ddeeee');
    testMatch.like(await a.find(record.id), {
      offsetBytes: 12,
      lastStartBytes: 8,
      metadata: { filename: 'a.txt', 'odd.key$': 'x' },
    });
    assert.equal(await chunkCount(a, record.id), 3);
    // The completion: one pod claims it; the other gets it only after the claim ran out.
    const claims = await Promise.all([
      a.claim(record.id, now, now + 30_000),
      b.claim(record.id, now, now + 30_000),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await b.claim(record.id, now + 1000, now + 31_000), false);
    assert.equal(await b.claim(record.id, now + 30_000, now + 60_000), true);
    testMatch.like(await a.find(record.id), {
      state: 'completing',
      claimedUntilMs: now + 60_000,
    });
    // Finished by one pod: the chunks go, the answer stays for a repeat on the other.
    await b.finish(record.id, now + 90_000, { status: 204, headers: { 'Upload-Offset': '12' } });
    testMatch.like(await a.find(record.id), {
      state: 'done',
      expiresAtMs: now + 90_000,
      claimedUntilMs: undefined,
      answer: { status: 204, headers: { 'Upload-Offset': '12' } },
    });
    assert.equal(await textOf(a.chunks(record.id)), '');
    assert.equal(await chunkCount(a, record.id), 0);
  }, 60_000);
}

/** Counts, expiry, a claim given back, kept parts and a removal across two pods. */
function lifecycleTest(pods: Pods): void {
  test('[file-t160] counts the active uploads of a caller, lists only the abandoned ones as expired, gives a claim back with its chunks and removes an upload with its chunks and parts', async () => {
    const [a, b] = await pods();
    const now = await a.now();
    const kept = recordOf(now, 4);
    const old = recordOf(now, 4, { expiresAtMs: now - 1000 });
    const other = recordOf(now, 4, { callerKey: 'u-2' });
    const done = recordOf(now, 0, { expiresAtMs: now - 1000 });
    for (const record of [kept, old, other, done]) {
      await a.create(record);
    }
    assert.equal(await b.claim(done.id, now, now + 1000), true);
    await b.finish(done.id, now + 60_000);
    assert.equal(await b.countActive('u-1', now), 1);
    assert.equal(await b.countActive('u-1', now - 2000), 2);
    // A done upload is never listed: purge removes it without the uploader.
    assert.deepEqual(await b.expired(now, 10), [old.id]);
    // A claim given back: uploading again, its chunks kept.
    assert.equal(await a.append(other.id, writeOf(0, 'abcd', now + 60_000)), true);
    assert.equal(await a.claim(other.id, now, now + 5000), true);
    await b.release(other.id);
    testMatch.like(await a.find(other.id), { state: 'uploading', claimedUntilMs: undefined });
    assert.equal(await textOf(a.chunks(other.id)), 'abcd');
    // A kept part drops the chunks it covers; a removal takes the parts and the chunks with it.
    await b.keepPart(other.id, { partNumber: 1, etag: 'e1', sizeBytes: 4, endBytes: 4 });
    await a.keepPart(other.id, { partNumber: 1, etag: 'e2', sizeBytes: 4, endBytes: 4 });
    testMatch.like(await b.parts(other.id), [{ partNumber: 1, etag: 'e2' }]);
    assert.equal(await chunkCount(a, other.id), 0);
    await a.remove(other.id);
    await b.remove(other.id);
    assert.equal(await a.find(other.id), undefined);
    assert.deepEqual(await a.parts(other.id), []);
    await b.keepPart(other.id, { partNumber: 2, etag: 'e3', sizeBytes: 4, endBytes: 8 });
    assert.deepEqual(await a.parts(other.id), []);
  }, 60_000);
}

/** An upload of big chunks, whose links are read in the order of the index. */
function bigChunksTest(pods: Pods): void {
  test('[file-t268] an upload of 40 chunks of a mebibyte is read whole, its links in ordered pages without the bytes, and removed with its chunks', async () => {
    const [a, b] = await pods();
    const now = await a.now();
    const record = recordOf(now, BIG_CHUNKS * BIG_CHUNK_BYTES);
    await a.create(record);
    const written = createHash('sha256');
    for (let index = 0; index < BIG_CHUNKS; index++) {
      const bytes = new Uint8Array(BIG_CHUNK_BYTES).fill(97 + (index % 26));
      written.update(bytes);
      const write: ChunkWrite = {
        startBytes: index * BIG_CHUNK_BYTES,
        bytes,
        digest: createHash('sha256').update(bytes).digest('hex'),
        expiresAtMs: now + 60_000,
      };
      assert.equal(await a.append(record.id, write), true);
    }
    const queries: (readonly [boolean, readonly string[] | undefined])[] = [];
    const find = b.chunkRecords.find.bind(b.chunkRecords);
    const spy = vi.spyOn(b.chunkRecords, 'find').mockImplementation((query) => {
      queries.push([query.orderBy !== undefined, query.select]);
      return find(query);
    });
    const read = createHash('sha256');
    let sizeBytes = 0;
    try {
      for await (const chunk of b.chunks(record.id)) {
        read.update(chunk);
        sizeBytes += chunk.byteLength;
      }
    } finally {
      spy.mockRestore();
    }
    assert.equal(sizeBytes, BIG_CHUNKS * BIG_CHUNK_BYTES);
    assert.equal(read.digest('hex'), written.digest('hex'));
    // The links: one ordered page, without the bytes.
    assert.deepEqual(queries, [[true, ['startBytes', 'sizeBytes', 'nonce', 'prevNonce']]]);
    await b.remove(record.id);
    assert.equal(await chunkCount(a, record.id), 0);
  }, 240_000);
}

/** Two pods that open at once on a new place, both creating the collections and indexes. */
export function schemaRaceTest(
  label: string,
  race: () => Promise<readonly PromiseSettledResult<void>[]>,
): void {
  test(`[file-t162] two pods opening at once both create the collections; neither fails (${label})`, async () => {
    const results = await race();
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(
        result.status,
        'fulfilled',
        result.status === 'rejected' ? String(result.reason) : '',
      );
    }
  }, 120_000);
}
