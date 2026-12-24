import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import type { ChunkStore, ChunkedUploadRecord } from '@leyyo/file-chunked';

/** What the store suite runs on: a new store of the case, opened by the suite. */
export interface ChunkStoreSuiteSetup {
  /** A new store with its tables or collections made: `() => recordsChunkStore({ store: 'main', shouldCreateCollections: true })`. */
  readonly store: () => Promise<ChunkStore>;
}

let count = 0;

/** A new upload record of `lengthBytes`, uploading, with a multipart upload when given. */
const recordOf = (lengthBytes: number, partBytes?: number): ChunkedUploadRecord => {
  count++;
  const now = Date.now();
  const id = `store-suite-${String(now)}-${String(count)}`;
  return {
    id,
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'u-1',
    lengthBytes,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: now,
    expiresAtMs: now + 60_000,
    ...(partBytes === undefined
      ? {}
      : { multipart: { key: `files/${id}`, uploadId: `up-${id}`, partBytes } }),
  };
};

/** The bytes of a chunk: `size` bytes of `value`. */
const bytesOf = (size: number, value: number): Uint8Array => new Uint8Array(size).fill(value);

/** Every byte of the chunks of an upload from `fromBytes`, as one array. */
const readAll = async (store: ChunkStore, id: string, fromBytes: number): Promise<number[]> => {
  const all: number[] = [];
  for await (const chunk of store.chunks(id, fromBytes)) {
    all.push(...chunk);
  }
  return all;
};

/**
 * The shared tests of the calls of a chunk store for native parts (the parts a target bucket
 * keeps): the multipart upload of a record, the kept parts, the chunks dropped up to a part and
 * read from an offset. Run it once per store: `chunkStoreSuite('sqlite', { store: ... })`.
 */
export function chunkStoreSuite(label: string, setup: ChunkStoreSuiteSetup): void {
  describe(`chunk store (${label})`, () => {
    /** A new opened store. */
    const opened = async (): Promise<ChunkStore> => {
      const store = await setup.store();
      await store.open();
      return store;
    };

    /** Appends chunks of the sizes, each of its own byte value (1, 2, ...), in order. */
    const appendAll = async (
      store: ChunkStore,
      record: ChunkedUploadRecord,
      sizes: readonly number[],
    ): Promise<void> => {
      let start = 0;
      for (const [index, size] of sizes.entries()) {
        const isAppended = await store.append(record.id, {
          startBytes: start,
          bytes: bytesOf(size, index + 1),
          digest: `d${String(index)}`,
          expiresAtMs: record.expiresAtMs,
        });
        assert.equal(isAppended, true);
        start += size;
      }
    };

    test('[file-t198] expiry and termination recheck the record before removing it', async () => {
      const store = await opened();
      const upload = recordOf(2);
      const cutoff = upload.createdAtMs + 100;
      await store.create({ ...upload, expiresAtMs: cutoff });
      assert.deepEqual(await store.expired(cutoff, 10), [upload.id]);
      await appendAll(store, upload, [2]);
      assert.equal(await store.removeInactive(upload.id, cutoff, true), undefined);
      assert.deepEqual(await readAll(store, upload.id, 0), [1, 1]);

      const expired = upload.expiresAtMs;
      assert.equal(await store.claim(upload.id, expired - 10, expired + 100, 'current'), true);
      assert.equal(await store.removeInactive(upload.id, expired, true), undefined);
      assert.equal(await store.removeInactive(upload.id, expired), undefined);
      assert.equal((await store.find(upload.id))?.completionClaim, 'current');

      const removed = await store.removeInactive(upload.id, expired + 100, true);
      assert.equal(removed?.completionClaim, 'current');
      assert.equal(await store.find(upload.id), undefined);
      assert.deepEqual(await readAll(store, upload.id, 0), []);
    });

    test('[file-t208] expired never lists an upload whose completion claim is live, so claims never fill a sweep batch', async () => {
      const store = await opened();
      // Far in the past, so uploads of the other tests never count.
      const cutoff = Date.now() - 10_000_000_000;
      const create = async (): Promise<string> => {
        const upload = { ...recordOf(0), expiresAtMs: cutoff };
        await store.create(upload);
        return upload.id;
      };
      const claimed = [await create(), await create(), await create()];
      for (const id of claimed) {
        assert.equal(await store.claim(id, cutoff - 10, cutoff + 1_000, 'live'), true);
      }
      const lapsed = await create();
      assert.equal(await store.claim(lapsed, cutoff - 10, cutoff + 50, 'lapsed'), true);
      const idle = await create();
      try {
        const ids = await store.expired(cutoff + 100, 2);
        assert.deepEqual([...ids].sort(), [idle, lapsed].sort());
      } finally {
        for (const id of [...claimed, lapsed, idle]) {
          await store.remove(id);
        }
      }
    });

    test('[file-t191] an expired completion cannot release, finish or discard its replacement', async () => {
      const store = await opened();
      const upload = recordOf(3);
      await store.create(upload);
      await appendAll(store, upload, [3]);
      const now = upload.createdAtMs;
      assert.equal(await store.claim(upload.id, now, now + 100, 'old'), true);
      assert.equal(await store.claim(upload.id, now + 101, now + 201, 'replacement'), true);
      assert.equal(await store.settleCompletion(upload.id, 'old', { kind: 'release' }), false);
      assert.equal(await store.settleCompletion(upload.id, 'old', { kind: 'discard' }), false);
      assert.equal(
        await store.settleCompletion(upload.id, 'old', {
          kind: 'finish',
          expiresAtMs: now + 600,
        }),
        false,
      );
      assert.equal((await store.find(upload.id))?.completionClaim, 'replacement');
      assert.deepEqual(await readAll(store, upload.id, 0), [1, 1, 1]);
      assert.equal(await store.claim(upload.id, now + 102, now + 202, 'third'), false);
      assert.equal(
        await store.settleCompletion(upload.id, 'replacement', {
          kind: 'finish',
          expiresAtMs: now + 600,
          answer: { status: 204, headers: {} },
        }),
        true,
      );
      assert.equal(await store.settleCompletion(upload.id, 'old', { kind: 'release' }), false);
      assert.equal((await store.find(upload.id))?.state, 'done');
      assert.equal((await store.find(upload.id))?.answer?.status, 204);
    });

    test("[file-t218] renewClaim moves only the live holder's claim on; a lost or settled claim cannot renew", async () => {
      const store = await opened();
      const upload = recordOf(2);
      await store.create(upload);
      await appendAll(store, upload, [2]);
      const now = upload.createdAtMs;
      assert.equal(await store.renewClaim(upload.id, 'holder', now + 500), false);
      assert.equal(await store.claim(upload.id, now, now + 100, 'holder'), true);
      assert.equal(await store.renewClaim(upload.id, 'other', now + 500), false);
      assert.equal(await store.renewClaim(upload.id, 'holder', now + 500), true);
      assert.equal((await store.find(upload.id))?.claimedUntilMs, now + 500);
      // Past the first lease the renewed claim still holds: no takeover, no removal.
      assert.equal(await store.claim(upload.id, now + 200, now + 300, 'intruder'), false);
      assert.equal(await store.removeInactive(upload.id, now + 200), undefined);
      assert.equal((await store.find(upload.id))?.completionClaim, 'holder');
      // Once it ran out another call takes it; the old holder can no longer renew it.
      assert.equal(await store.claim(upload.id, now + 501, now + 600, 'next'), true);
      assert.equal(await store.renewClaim(upload.id, 'holder', now + 900), false);
      assert.equal(await store.settleCompletion(upload.id, 'next', { kind: 'release' }), true);
      assert.equal(await store.renewClaim(upload.id, 'next', now + 900), false);
      assert.equal(await store.renewClaim(`${upload.id}-missing`, 'next', now + 900), false);
      await store.remove(upload.id);
    });

    test('[file-t143] a record keeps its multipart upload, marked assembled on its own; one without has none', async () => {
      const store = await opened();
      const plain = recordOf(10);
      const native = recordOf(10, 4);
      await store.create(plain);
      await store.create(native);
      assert.equal((await store.find(plain.id))?.multipart, undefined);
      assert.deepEqual((await store.find(native.id))?.multipart, native.multipart);
      await store.markAssembled(native.id);
      await store.markAssembled(plain.id);
      assert.deepEqual((await store.find(native.id))?.multipart, {
        ...native.multipart,
        isAssembled: true,
      });
      assert.equal((await store.find(plain.id))?.multipart, undefined);
      await store.remove(plain.id);
      await store.remove(native.id);
    });

    test('[file-t144] a kept part drops the chunks that end at or before its end; the chunks are read from an offset, the first one cut', async () => {
      const store = await opened();
      const record = recordOf(10, 4);
      await store.create(record);
      // Chunks [0,3) of 1, [3,6) of 2, [6,10) of 3.
      await appendAll(store, record, [3, 3, 4]);
      await store.keepPart(record.id, { partNumber: 1, etag: 'e1', sizeBytes: 4, endBytes: 4 });
      // The chunk of [0,3) is dropped; [3,6) holds the 5th byte on.
      assert.deepEqual(await readAll(store, record.id, 4), [2, 2, 3, 3, 3, 3]);
      assert.deepEqual(await readAll(store, record.id, 6), [3, 3, 3, 3]);
      // Writing a number again replaces its part.
      await store.keepPart(record.id, { partNumber: 1, etag: 'e1b', sizeBytes: 4, endBytes: 4 });
      await store.keepPart(record.id, { partNumber: 2, etag: 'e2', sizeBytes: 4, endBytes: 8 });
      testMatch.like(await store.parts(record.id), [
        { partNumber: 1, etag: 'e1b', sizeBytes: 4, endBytes: 4 },
        { partNumber: 2, etag: 'e2', sizeBytes: 4, endBytes: 8 },
      ]);
      assert.equal((await store.parts(record.id)).length, 2);
      assert.deepEqual(await readAll(store, record.id, 8), [3, 3]);
      await store.remove(record.id);
    });

    test('[file-t284] appendPart keeps a part and moves the offset over it at once, of two calls at one offset one wins; it drops the chunks it covers, and refuses another offset or an upload that is gone', async () => {
      const store = await opened();
      const record = recordOf(22, 4);
      await store.create(record);
      const { expiresAtMs } = record;
      const later = expiresAtMs + 5_000;
      const part = (partNumber: number) => ({
        partNumber,
        etag: `e${String(partNumber)}`,
        sizeBytes: 4,
        endBytes: partNumber * 4,
      });
      const write = (startBytes: number, partNumber: number, chunkStartBytes: number) =>
        store.appendPart(record.id, {
          startBytes,
          part: part(partNumber),
          chunkStartBytes,
          digest: `d${String(partNumber)}`,
          expiresAtMs: later,
        });
      // Three bytes in the store, then a chunk from 3 on fills the parts 1 and 2 and leaves two bytes.
      await appendAll(store, record, [3]);
      assert.equal(await write(0, 1, 0), false);
      assert.deepEqual(await store.parts(record.id), []);
      assert.equal(await write(3, 1, 3), true);
      testMatch.like(await store.find(record.id), {
        offsetBytes: 4,
        lastStartBytes: 3,
        lastDigest: 'd1',
        expiresAtMs: later,
      });
      assert.deepEqual(await readAll(store, record.id, 4), []);
      // A call that read the offset before: nothing of the winner changes.
      assert.equal(await write(3, 1, 3), false);
      assert.equal(await write(4, 2, 3), true);
      assert.deepEqual(await store.parts(record.id), [part(1), part(2)]);
      const isAppended = await store.append(record.id, {
        startBytes: 8,
        chunkStartBytes: 3,
        bytes: bytesOf(6, 7),
        digest: 'whole',
        expiresAtMs: later,
      });
      assert.equal(isAppended, true);
      testMatch.like(await store.find(record.id), {
        offsetBytes: 14,
        lastStartBytes: 3,
        lastDigest: 'whole',
      });
      // A part cut from the store between two that were not.
      await store.keepPart(record.id, part(3));
      assert.deepEqual(await readAll(store, record.id, 12), [7, 7]);
      assert.equal(await write(14, 4, 14), true);
      assert.equal(await write(16, 5, 14), true);
      assert.deepEqual(await store.parts(record.id), [1, 2, 3, 4, 5].map(part));
      // The next chunk after a part is read alone.
      await store.append(record.id, {
        startBytes: 20,
        bytes: bytesOf(2, 9),
        digest: 'end',
        expiresAtMs: later,
      });
      assert.deepEqual(await readAll(store, record.id, 20), [9, 9]);
      // Two calls at one offset, each with the tag of its own write: the part kept is the winner's.
      const raced = recordOf(8, 4);
      await store.create(raced);
      const won = await Promise.all(
        ['a', 'b'].map((etag) =>
          store.appendPart(raced.id, {
            startBytes: 0,
            part: { ...part(1), etag },
            chunkStartBytes: 0,
            digest: etag,
            expiresAtMs: later,
          }),
        ),
      );
      assert.equal(won.filter(Boolean).length, 1);
      const etag = won[0] === true ? 'a' : 'b';
      assert.deepEqual(await store.parts(raced.id), [{ ...part(1), etag }]);
      testMatch.like(await store.find(raced.id), { offsetBytes: 4, lastDigest: etag });
      await store.remove(raced.id);
      const now = Date.now();
      assert.equal(await store.claim(record.id, now, now + 60_000), true);
      assert.equal(await write(22, 6, 22), false);
      await store.finish(record.id, now + 60_000);
      assert.deepEqual(await store.parts(record.id), []);
      await store.remove(record.id);
      assert.equal(await write(22, 6, 22), false);
      assert.deepEqual(await store.parts(record.id), []);
    });

    test('[file-t145] finishing or removing an upload drops its kept parts', async () => {
      const store = await opened();
      const done = recordOf(8, 4);
      const removed = recordOf(8, 4);
      for (const record of [done, removed]) {
        await store.create(record);
        await appendAll(store, record, [8]);
        await store.keepPart(record.id, { partNumber: 1, etag: 'e', sizeBytes: 4, endBytes: 4 });
      }
      assert.equal(await store.claim(done.id, Date.now(), Date.now() + 60_000), true);
      await store.finish(done.id, Date.now() + 60_000);
      assert.deepEqual(await store.parts(done.id), []);
      testMatch.like(await store.find(done.id), { state: 'done' });
      await store.remove(removed.id);
      assert.deepEqual(await store.parts(removed.id), []);
      assert.equal(await store.find(removed.id), undefined);
      await store.remove(done.id);
    });
  });
}
