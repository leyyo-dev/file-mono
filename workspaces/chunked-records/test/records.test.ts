import { beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { chunkStores, ChunkedUploader } from '@leyyo/file-chunked';
import {
  ChunkedRecords,
  FILE_RECORDS_NAMESPACE,
  type RecordsChunkStore,
  type RecordsChunkStoreOptions,
} from '@leyyo/file-chunked-records';
import { recordsChunkStore } from '../src/records-chunk-store.ts';
import { chunkStoreSuite } from '@leyyo/file-testing';
import { recordOf, schemaRaceTest, sharedStoreScenarios, textOf, writeOf } from './scenarios.ts';

let count = 0;

/** A connected memory record store of its own, on `clock` when given. */
async function memoryRecordStore(clock?: () => number): Promise<RecordStore> {
  count++;
  const setup = MemoryRecordStore.create(`chunked-records-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store on `entity`, its schema made and opened. */
async function opened(
  entity: RecordStore,
  options: RecordsChunkStoreOptions = {},
): Promise<RecordsChunkStore> {
  const store = recordsChunkStore({
    store: entity.name,
    shouldCreateCollections: true,
    ...options,
  });
  await store.open();
  return store;
}

beforeAll(() => {
  // The table prefix is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

beforeEach(() => {
  recordStores.$testReset();
});

chunkStoreSuite('records store on memory', {
  store: async () =>
    recordsChunkStore({ store: (await memoryRecordStore()).name, shouldCreateCollections: true }),
});

sharedStoreScenarios('memory', async () => {
  const entity = await memoryRecordStore();
  return [await opened(entity), await opened(entity)];
});

schemaRaceTest('memory', async () => {
  const name = (await memoryRecordStore()).name;
  return Promise.allSettled(
    [1, 2].map((): Promise<void> =>
      recordsChunkStore({ store: name, shouldCreateCollections: true }).open(),
    ),
  );
});

describe('the records chunk store', () => {
  test('[file-t158] keeps three collections in the namespace file, plans them with their indexes and sizes a chunk to the largest record as base64', async () => {
    const entity = await memoryRecordStore();
    const store = await opened(entity);
    assert.equal(FILE_RECORDS_NAMESPACE, 'file');
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(store.uploadRecords.table, 'leyyo_file_uploads');
    assert.equal(store.chunkRecords.table, 'leyyo_file_upload_chunks');
    assert.equal(store.partRecords.table, 'leyyo_file_upload_parts');
    assert.deepEqual(await store.planSchema(), [
      'collection leyyo_file_uploads, index ix_leyyo_file_uploads_caller (callerKey, state, expiresAtMs), index ix_leyyo_file_uploads_expiry (state, expiresAtMs), index ix_leyyo_file_uploads_ttl (keptUntilMs)',
      'collection leyyo_file_upload_chunks, index ix_leyyo_file_upload_chunks_upload (uploadId, startBytes)',
      'collection leyyo_file_upload_parts, index ix_leyyo_file_upload_parts_upload (uploadId, partNumber)',
    ]);
    // 16 MiB of the memory store, less 4 KiB, as base64, in whole KiB.
    assert.equal(store.maxChunkBytes, 12_579_840);
    assert.equal(
      recordsChunkStore({ store: entity.name, maxChunkBytes: 65_536 }).maxChunkBytes,
      65_536,
    );
    assert.equal(
      testTool.codeOf(() => recordsChunkStore({ maxChunkBytes: 0 })),
      'leyyo.file.chunked.records.invalid-chunk-size',
    );
    testMatch.like(await testTool.rejectionOf(recordsChunkStore({ store: 'nowhere' }).open()), {
      code: 'leyyo.record.store.not-found',
    });
  });

  /** A completing upload of no bytes that expired at `expiresAtMs`, its claim live until `untilMs`. */
  const completing = async (
    store: RecordsChunkStore,
    expiresAtMs: number,
    untilMs: number,
    id?: string,
  ): Promise<string> => {
    const upload = recordOf(1_000_000, 0, { expiresAtMs, ...(id === undefined ? {} : { id }) });
    await store.create(upload);
    assert.equal(await store.claim(upload.id, expiresAtMs - 10, untilMs, 'pod-a'), true);
    return upload.id;
  };

  test('[file-t265] a completion another pod finishes between two pages of expired hides no abandoned upload behind it', async () => {
    const store = await opened(await memoryRecordStore());
    const now = 2_000_000;
    // By expiry: two live claims, an abandoned completion, two live claims.
    const first = await completing(store, 1_000_001, now + 1000);
    await completing(store, 1_000_002, now + 1000);
    const abandoned = await completing(store, 1_000_003, now - 1);
    await completing(store, 1_000_004, now + 1000);
    await completing(store, 1_000_005, now + 1000);
    const find = store.uploadRecords.find.bind(store.uploadRecords);
    let reads = 0;
    const spy = vi.spyOn(store.uploadRecords, 'find').mockImplementation(async (query) => {
      const page = await find(query);
      reads++;
      // After the first page of the completing ones (the read before it is the uploading ones).
      if (reads === 2) {
        await store.settleCompletion(first, 'pod-a', { kind: 'finish', expiresAtMs: now + 5000 });
      }
      return page;
    });
    try {
      assert.deepEqual(await store.expired(now, 2), [abandoned]);
    } finally {
      spy.mockRestore();
    }
  });

  test('[file-t266] completions of one expiry, more of them than one read takes, are each read once while one read before leaves, and the abandoned ones behind are listed', async () => {
    const store = await opened(await memoryRecordStore());
    const now = 2_000_000;
    // 1002 completions that expired in one millisecond: their order is the upload id alone. The
    // first 1000 have a live claim; the last two are abandoned.
    const ids = Array.from({ length: 1002 }, (_, index) => `u-${String(index).padStart(4, '0')}`);
    for (const [index, id] of ids.entries()) {
      await completing(store, 1_000_001, index < 1000 ? now + 1000 : now - 1, id);
    }
    const read: string[] = [];
    const find = store.uploadRecords.find.bind(store.uploadRecords);
    let reads = 0;
    const spy = vi.spyOn(store.uploadRecords, 'find').mockImplementation(async (query) => {
      const page = await find(query);
      reads++;
      read.push(...page.map((r) => r.key));
      // After the first page of the completing ones: another pod finishes the first of them.
      if (reads === 2) {
        await store.settleCompletion(ids[0] ?? '', 'pod-a', {
          kind: 'finish',
          expiresAtMs: now + 5000,
        });
      }
      return page;
    });
    try {
      assert.deepEqual([...(await store.expired(now, 1000))].sort(), ids.slice(1000));
    } finally {
      spy.mockRestore();
    }
    assert.deepEqual([...read].sort(), ids);
  });

  test('[file-t267] an upload of more chunk records than one read takes is read whole while a chunk record read before is removed between two pages', async () => {
    const store = await opened(await memoryRecordStore());
    const now = Date.now();
    const record = recordOf(now, 1100);
    await store.create(record);
    // A loser's chunk at the first offset, then 1100 chunks of one byte: 1101 chunk records.
    const loser = `${record.id}.${'0'.padStart(16, '0')}.-loser`;
    await store.chunkRecords.insertIfAbsent(loser, {
      uploadId: record.id,
      startBytes: 0,
      sizeBytes: 1,
      nonce: '-loser',
      data: Buffer.from('z').toString('base64'),
    });
    let text = '';
    for (let index = 0; index < 1100; index++) {
      const letter = String.fromCharCode(97 + (index % 26));
      assert.equal(await store.append(record.id, writeOf(index, letter, now + 60_000)), true);
      text += letter;
    }
    const queries: (readonly [boolean, number | undefined, boolean])[] = [];
    const find = store.chunkRecords.find.bind(store.chunkRecords);
    const spy = vi.spyOn(store.chunkRecords, 'find').mockImplementation(async (query) => {
      const page = await find(query);
      queries.push([query.after !== undefined, query.offset, query.orderBy !== undefined]);
      // After the first ordered page (the read before it found the upload too large for one).
      if (queries.length === 2) {
        await store.chunkRecords.remove(loser);
      }
      return page;
    });
    try {
      assert.equal(await textOf(store.chunks(record.id)), text);
    } finally {
      spy.mockRestore();
    }
    // One read without an order, then two ordered pages, the second after the place of the last
    // link of the first; no offset.
    assert.deepEqual(queries, [
      [false, undefined, false],
      [false, undefined, true],
      [true, undefined, true],
    ]);
  });

  test("[file-t161] a done upload answers repeats until its keep time by the store's clock, then reads as missing and the sweep purges it with the record layer's expire", async () => {
    let now = 1_000_000;
    const entity = await memoryRecordStore(() => now);
    const store = await opened(entity, { clockRefreshMs: 0 });
    const done = recordOf(now, 4);
    const abandoned = recordOf(now, 4, { expiresAtMs: now + 5000 });
    await store.create(done);
    await store.create(abandoned);
    assert.equal(await store.append(done.id, writeOf(0, 'abcd', now + 5000)), true);
    assert.equal(await store.claim(done.id, now, now + 1000), true);
    await store.finish(done.id, now + 10_000, { status: 204, headers: {} });
    now += 9_000;
    testMatch.like(await store.find(done.id), { state: 'done', expiresAtMs: 1_010_000 });
    assert.deepEqual(await store.expired(now, 10), [abandoned.id]);
    now += 1_000;
    // Past its keep time: missing at once, before any purge.
    assert.equal(await store.find(done.id), undefined);
    assert.equal(await textOf(store.chunks(done.id)), '');
    chunkStores.attach('records-sweep', store);
    const uploader = ChunkedUploader.create('records-sweep').store('records-sweep').attach();
    assert.equal(await uploader.sweep(), 1);
    assert.equal(await store.find(abandoned.id), undefined);
    assert.equal(await store.uploadRecords.collection.count([], { isConsistent: true }), 0);
  });

  test('[file-t168] keeps the metadata as JSON text: a name the client chose is never a field of the store', async () => {
    const store = await opened(await memoryRecordStore());
    const record = recordOf(Date.now(), 4, {
      metadata: { filename: 'a.txt', 'odd.key$': 'x', state: 'done' },
    });
    await store.create(record);
    const found = await store.uploadRecords.get(record.id);
    assert.ok(found !== undefined);
    assert.equal(typeof found.value['metadata'], 'string');
    for (const name of ['filename', 'odd.key$']) {
      assert.equal(Object.hasOwn(found.value, name), false, name);
    }
    assert.equal(found.value['state'], 'uploading');
    testMatch.like(await store.find(record.id), {
      state: 'uploading',
      metadata: { filename: 'a.txt', 'odd.key$': 'x', state: 'done' },
    });
  });

  test('[file-t169] a chunk of a loser left behind (its pod died between the two writes) is never read', async () => {
    const store = await opened(await memoryRecordStore());
    const now = Date.now();
    const record = recordOf(now, 8);
    await store.create(record);
    assert.equal(await store.append(record.id, writeOf(0, 'aaaa', now + 60_000)), true);
    // The loser wrote its chunk at the same offset and died before it moved the offset.
    const inserted = await store.chunkRecords.insertIfAbsent(
      `${record.id}.${'0'.padStart(16, '0')}.loser`,
      {
        uploadId: record.id,
        startBytes: 0,
        sizeBytes: 4,
        nonce: 'loser',
        data: Buffer.from('zzzz').toString('base64'),
      },
    );
    assert.equal(inserted.isInserted, true);
    assert.equal(await store.append(record.id, writeOf(4, 'bbbb', now + 60_000)), true);
    assert.equal(await textOf(store.chunks(record.id)), 'aaaabbbb');
    assert.equal(await textOf(store.chunks(record.id, 2)), 'aabbbb');
  });

  test("[file-t163] the uploader takes its time from the store's clock: its now, and the sweep without a time", async () => {
    let now = 5_000_000;
    const entity = await memoryRecordStore(() => now);
    const store = await opened(entity, { clockRefreshMs: 0 });
    chunkStores.attach('records-clock', store);
    const uploader = ChunkedUploader.create('records-clock').store('records-clock').attach();
    assert.equal(await uploader.now(), 5_000_000);
    const soon = recordOf(now, 4, { expiresAtMs: now + 1000 });
    const later = recordOf(now, 4, { expiresAtMs: now + 60_000 });
    await store.create(soon);
    await store.create(later);
    assert.equal(await uploader.sweep(), 0);
    now += 1000;
    assert.equal(await uploader.now(), 5_001_000);
    assert.equal(await uploader.sweep(), 1);
    assert.equal(await store.find(soon.id), undefined);
    testMatch.like(await store.find(later.id), { state: 'uploading' });
  });
  test('[file-t238] ChunkedRecords attaches the store to chunkStores once, and only after configure', async () => {
    const entity = await memoryRecordStore();
    assert.equal(
      testTool.codeOf(() => ChunkedRecords.create('records-setup').attach()),
      'leyyo.file.chunked.records.not-configured',
    );
    const setup = ChunkedRecords.create('records-setup').configure({ store: entity.name });
    assert.equal(
      testTool.codeOf(() => setup.configure({ store: entity.name })),
      'leyyo.file.chunked.records.configured',
    );
    const store = setup.attach();
    assert.equal(chunkStores.get('records-setup'), store);
    assert.equal(
      testTool.codeOf(() =>
        ChunkedRecords.create('records-setup').configure({ store: entity.name }).attach(),
      ),
      'leyyo.file.chunked.store-name-taken',
    );
    const uploader = ChunkedUploader.create('records-setup').store('records-setup').attach();
    assert.equal(uploader.store, store);
  });
});
