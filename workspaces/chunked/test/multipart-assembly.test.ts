import { strict as assert } from 'node:assert';
import { test, vi } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { ServiceUnavailableError } from '@leyyo/core';
import { chunkAssembler, type AssemblyTarget } from '../src/assembler.ts';
import { ChunkedUploader, ChunkedUploadStalledError, chunkedUploaders } from '@leyyo/file-chunked';
import { partCutter } from '../src/part-cutter.ts';
import type { ChunkedUploadRecord } from '../src/store.ts';
import { StallDeadline } from '../src/stall-deadline.ts';
import { memoryChunkStore } from '../src/testing/memory.ts';

test('[file-t197] a late multipart completion cannot discard the object of a successful retry', async () => {
  const bucket = BucketMemory.create('multipart-deadline').configure({}).attach();
  await bucket.connect();
  const native = await bucket.startMultipart('upload');
  const bytes = new Uint8Array([1, 2, 3]);
  const part = await bucket.putPart(native, 1, bytes);
  const store = memoryChunkStore();
  const record: ChunkedUploadRecord = {
    id: 'upload',
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: bytes.length,
    offsetBytes: bytes.length,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart: { ...native, partBytes: bytes.length },
  };
  await store.create(record);
  await store.keepPart(record.id, { ...part, endBytes: bytes.length });
  const target = {
    form: 'bucket',
    uploader: { store, target: bucket, settings: { completionLeaseMs: 100 } },
  } as unknown as AssemblyTarget;
  const original = bucket.completeMultipart.bind(bucket);
  const release = Promise.withResolvers<undefined>();
  const returned = Promise.withResolvers<undefined>();
  const complete = vi
    .spyOn(bucket, 'completeMultipart')
    .mockImplementationOnce(async (upload, parts) => {
      await release.promise;
      try {
        return await original(upload, parts);
      } finally {
        returned.resolve(undefined);
      }
    });
  const assemble = async (now: number, claim: string) => {
    assert.equal(await store.claim(record.id, now, now + 100, claim), true);
    const current = await store.find(record.id);
    assert.ok(current);
    return chunkAssembler.assemble(target, current, 8);
  };
  try {
    await assert.rejects(assemble(0, 'old'), ChunkedUploadStalledError);
    assert.equal(complete.mock.calls.length, 1);
    assert.equal((await store.find(record.id))?.multipart?.isAssembled, true);
    complete.mockImplementationOnce((upload, parts) =>
      original({ ...upload, uploadId: 'missing' }, parts),
    );
    await assert.rejects(assemble(101, 'retry-one'), ServiceUnavailableError);
    assert.equal(await store.settleCompletion(record.id, 'retry-one', { kind: 'release' }), true);
    const result = await assemble(102, 'winner');
    assert.equal(result.sizeBytes, bytes.length);
    assert.equal(
      await store.settleCompletion(record.id, 'winner', { kind: 'finish', expiresAtMs: 1000 }),
      true,
    );
    release.resolve(undefined);
    await returned.promise;
    assert.deepEqual(await bucket.read(native.key), bytes);
    assert.equal(await store.settleCompletion(record.id, 'old', { kind: 'discard' }), false);
  } finally {
    release.resolve(undefined);
    complete.mockRestore();
    await bucket.close();
    buckets.$testReset();
  }
});

test('[file-t199] an expired uncertain multipart upload leaves the object at a shared key intact', async () => {
  const bucket = BucketMemory.create('multipart-expiry').configure({}).attach();
  await bucket.connect();
  const native = await bucket.startMultipart('shared-key');
  const bytes = new Uint8Array([9, 8, 7]);
  const store = memoryChunkStore();
  const uploader = ChunkedUploader.create('multipart-expiry').store(store).target(bucket).attach();
  try {
    await uploader.open();
    await store.create({
      id: 'expired-upload',
      uploader: uploader.name,
      route: 'Files.upload',
      callerKey: 'caller',
      lengthBytes: bytes.length,
      offsetBytes: bytes.length,
      metadata: {},
      state: 'completing',
      createdAtMs: 0,
      expiresAtMs: 100,
      claimedUntilMs: 150,
      completionClaim: 'expired',
      multipart: { ...native, partBytes: bytes.length, isAssembled: true },
    });
    // Another writer may already have published to this key.
    await bucket.put(native.key, bytes);
    const removeObject = vi.spyOn(bucket, 'delete');
    assert.equal(await uploader.sweep(151), 1);
    assert.equal(await store.find('expired-upload'), undefined);
    assert.equal(removeObject.mock.calls.length, 0);
    assert.deepEqual(await bucket.read(native.key), bytes);
    await assert.rejects(bucket.putPart(native, 1, bytes), { name: 'BucketObjectNotFoundError' });
  } finally {
    await uploader.close();
    await bucket.close();
    chunkedUploaders.$testReset();
    buckets.$testReset();
  }
});

test('[file-t202] completion uses a part kept while its chunk read was pending', async () => {
  const bucket = BucketMemory.create('multipart-concurrent').configure({}).attach();
  await bucket.connect();
  const native = await bucket.startMultipart('in-order');
  const store = memoryChunkStore();
  const partBytes = Math.max(5 * 1024 * 1024, bucket.partLimits.minPartBytes);
  const record: ChunkedUploadRecord = {
    id: 'concurrent-upload',
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: 2 * partBytes,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart: { ...native, partBytes },
  };
  await store.create(record);
  const bytes = new Uint8Array(2 * partBytes).fill(1);
  bytes.fill(2, partBytes);
  await store.append(record.id, {
    startBytes: 0,
    bytes: bytes.subarray(0, partBytes),
    digest: 'first',
    expiresAtMs: 10_000,
  });
  const first = await store.find(record.id);
  assert.ok(first?.multipart);
  const ready = Promise.withResolvers<undefined>();
  const earlier = Promise.withResolvers<undefined>();
  const readerWaiting = Promise.withResolvers<undefined>();
  const read = Promise.withResolvers<undefined>();
  const nativePut = bucket.putPart.bind(bucket);
  const writes = vi.spyOn(bucket, 'putPart').mockImplementationOnce(async (...args) => {
    ready.resolve(undefined);
    await earlier.promise;
    return nativePut(...args);
  });
  const chunks = store.chunks.bind(store);
  const reads = vi.spyOn(store, 'chunks');
  const target = {
    form: 'bucket',
    uploader: { store, target: bucket, settings: { completionLeaseMs: 2_000 } },
  } as unknown as AssemblyTarget;
  const deadline = new StallDeadline(2_000);
  const cutting = partCutter.cut(target.uploader, first, first.multipart, {
    isLast: false,
    deadline,
  });
  try {
    await ready.promise;
    await store.append(record.id, {
      startBytes: partBytes,
      bytes: bytes.subarray(partBytes),
      digest: 'last',
      expiresAtMs: 10_000,
    });
    assert.equal(await store.claim(record.id, 0, 2_000, 'final'), true);
    const complete = await store.find(record.id);
    assert.ok(complete);
    reads.mockImplementationOnce(async function* (_id, fromBytes): AsyncGenerator<Uint8Array> {
      readerWaiting.resolve(undefined);
      await read.promise;
      yield* chunks(record.id, fromBytes);
    });
    const assembling = chunkAssembler.assemble(target, complete, 8);
    await readerWaiting.promise;
    earlier.resolve(undefined);
    await cutting;
    read.resolve(undefined);
    await assembling;
    const result = await bucket.read(native.key);
    assert.equal(result.length, bytes.length);
    assert.equal(result[0], 1);
    assert.equal(result[partBytes], 2);
    assert.equal(writes.mock.calls.length, 2);
  } finally {
    earlier.resolve(undefined);
    read.resolve(undefined);
    await cutting.catch(() => undefined);
    deadline.stop();
    reads.mockRestore();
    writes.mockRestore();
    await bucket.close();
    buckets.$testReset();
  }
});

test('[file-t205] a hung early part write is released at its stall; the completion writes the part again', async () => {
  const partInFlight = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const write = vi
    .fn()
    .mockImplementationOnce(async () => {
      partInFlight.resolve(undefined);
      await release.promise;
      return { partNumber: 1, etag: 'stale', sizeBytes: 3 };
    })
    .mockImplementation(() => Promise.resolve({ partNumber: 1, etag: 'part-one', sizeBytes: 3 }));
  const complete = vi.fn(() => Promise.resolve());
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  const store = memoryChunkStore();
  const record: ChunkedUploadRecord = {
    id: 'local-writer',
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: 3,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart: { key: 'local-writer', uploadId: 'native', partBytes: 3 },
  };
  await store.create(record);
  assert.equal(
    await store.append(record.id, {
      startBytes: 0,
      bytes: new Uint8Array([1, 2, 3]),
      digest: 'first',
      expiresAtMs: 10_000,
    }),
    true,
  );
  const uploaded = await store.find(record.id);
  assert.ok(uploaded?.multipart);
  const target = {
    form: 'bucket',
    uploader: {
      store,
      target: {
        putPart: write,
        completeMultipart: complete,
        get: () => Promise.resolve({ body, info: { size: 3 } }),
      },
      settings: { completionLeaseMs: 100 },
    },
  } as unknown as AssemblyTarget;
  const deadline = new StallDeadline(5_000);
  try {
    // The early cut gives up its hung write at its stall and frees the upload's writer slot.
    await partCutter.cutQuietly(target.uploader, uploaded, uploaded.multipart);
    await partInFlight.promise;
    assert.equal(await store.claim(record.id, 0, 100, 'final'), true);
    const claimed = await store.find(record.id);
    assert.ok(claimed?.multipart);
    const object = await partCutter.assemble(target.uploader, claimed, claimed.multipart, {
      headBytes: 3,
      deadline,
    });
    assert.equal(object.sizeBytes, 3);
    assert.equal(write.mock.calls.length, 2);
    assert.deepEqual(complete.mock.calls[0], [
      { key: 'local-writer', uploadId: 'native' },
      [{ partNumber: 1, etag: 'part-one', sizeBytes: 3 }],
    ]);
  } finally {
    deadline.stop();
    release.resolve(undefined);
  }
});

test('[file-t204] multipart probing cancels an oversized range response after its prefix', async () => {
  const store = memoryChunkStore();
  const multipart = { key: 'file', uploadId: 'native', partBytes: 8 };
  const record: ChunkedUploadRecord = {
    id: 'range-upload',
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: 8,
    offsetBytes: 8,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart,
  };
  await store.create(record);
  await store.keepPart(record.id, { partNumber: 1, etag: 'part-one', sizeBytes: 8, endBytes: 8 });
  assert.equal(await store.claim(record.id, 0, 500, 'probe'), true);
  const claimed = await store.find(record.id);
  assert.ok(claimed);

  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      // The response provides more bytes than requested and never sends EOF.
    },
    cancel,
  });
  const target = {
    form: 'bucket',
    uploader: {
      store,
      settings: { completionLeaseMs: 500 },
      target: {
        completeMultipart: () => Promise.resolve(),
        get: () => Promise.resolve({ body, info: { size: 8 } }),
      },
    },
  } as unknown as AssemblyTarget;
  const result = await chunkAssembler.assemble(target, claimed, 2);
  assert.deepEqual(result.head, new Uint8Array([1, 2]));
  assert.equal(result.sizeBytes, 8);
  assert.equal(cancel.mock.calls.length, 1);
  assert.equal(body.locked, false);
});
