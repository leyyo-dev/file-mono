import { beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { entityStores, type EntityStore } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { ChunkedUploader } from '@leyyo/file-chunked';
import {
  FILE_RECORDS_NAMESPACE,
  recordsChunkStore,
  type RecordsChunkStore,
  type RecordsChunkStoreOptions,
} from '@leyyo/file-chunked-records';
import { chunkStoreSuite } from '@leyyo/file-testing';
import { recordOf, schemaRaceTest, sharedStoreScenarios, textOf, writeOf } from './scenarios.ts';

let count = 0;

/** A connected memory entity store of its own, on `clock` when given. */
async function memoryEntityStore(clock?: () => number): Promise<EntityStore> {
  count++;
  const setup = MemoryEntityStore.create(`chunked-records-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store on `entity`, its schema made and opened. */
async function opened(
  entity: EntityStore,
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
  entityStores.$testReset();
});

chunkStoreSuite('records store on memory', {
  store: async () =>
    recordsChunkStore({ store: (await memoryEntityStore()).name, shouldCreateCollections: true }),
});

sharedStoreScenarios('memory', async () => {
  const entity = await memoryEntityStore();
  return [await opened(entity), await opened(entity)];
});

schemaRaceTest('memory', async () => {
  const name = (await memoryEntityStore()).name;
  return Promise.allSettled(
    [1, 2].map((): Promise<void> =>
      recordsChunkStore({ store: name, shouldCreateCollections: true }).open(),
    ),
  );
});

describe('the records chunk store', () => {
  test('[file-t158] keeps three collections in the namespace file, plans them with their indexes and sizes a chunk to the largest record as base64', async () => {
    const entity = await memoryEntityStore();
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
      code: 'leyyo.entity.store.not-found',
    });
  });

  test("[file-t161] a done upload answers repeats until its keep time by the store's clock, then reads as missing and the sweep purges it with the record layer's expire", async () => {
    let now = 1_000_000;
    const entity = await memoryEntityStore(() => now);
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
    const uploader = ChunkedUploader.create('records-sweep').store(store).attach();
    assert.equal(await uploader.sweep(), 1);
    assert.equal(await store.find(abandoned.id), undefined);
    assert.equal(await store.uploadRecords.collection.count([], { isConsistent: true }), 0);
  });

  test("[file-t163] the uploader takes its time from the store's clock: its now, and the sweep without a time", async () => {
    let now = 5_000_000;
    const entity = await memoryEntityStore(() => now);
    const store = await opened(entity, { clockRefreshMs: 0 });
    const uploader = ChunkedUploader.create('records-clock').store(store).attach();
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
});
