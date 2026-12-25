import { strict as assert } from 'node:assert';
import { beforeAll, test, vi } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { DeveloperError, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  chunkStores,
  ChunkedUploader,
  ChunkedUploadStalledError,
  chunkedUploaders,
  type ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';
import type { AssemblyTarget, chunkAssembler as chunkAssemblerOfSource } from '../src/assembler.ts';
import type { partCutter as partCutterOfSource } from '../src/part-cutter.ts';
import type { StallDeadline as StallDeadlineOfSource } from '../src/stall-deadline.ts';

// The assembler, the part cutter and the stall deadline are internal: this file runs on the sources only (see CONTRIBUTING.md). Under `dist` a
// static import would register the package's classes a second time beside the built copy.
const IS_DIST = process.env['LEYYO_TEST_MODE'] === 'dist';
let chunkAssembler: typeof chunkAssemblerOfSource;
let partCutter: typeof partCutterOfSource;
let StallDeadline: typeof StallDeadlineOfSource;

beforeAll(async () => {
  if (!IS_DIST) {
    ({ chunkAssembler } = await import('../src/assembler.ts'));
    ({ partCutter } = await import('../src/part-cutter.ts'));
    ({ StallDeadline } = await import('../src/stall-deadline.ts'));
  }
});

test.skipIf(IS_DIST)(
  '[file-t197] a late multipart completion cannot discard the object of a successful retry',
  async () => {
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
  },
);

test.skipIf(IS_DIST)(
  '[file-t199] an expired uncertain multipart upload leaves the object at a shared key intact',
  async () => {
    const bucket = BucketMemory.create('multipart-expiry').configure({}).attach();
    await bucket.connect();
    const native = await bucket.startMultipart('shared-key');
    const bytes = new Uint8Array([9, 8, 7]);
    const store = memoryChunkStore();
    chunkStores.attach('multipart-expiry', store);
    const uploader = ChunkedUploader.create('multipart-expiry')
      .store('multipart-expiry')
      .target(bucket)
      .attach();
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
  },
);

test.skipIf(IS_DIST)(
  '[file-t202] completion uses a part kept while its chunk read was pending',
  async () => {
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
  },
);

test.skipIf(IS_DIST)(
  '[file-t205] a hung early part write is released at its stall; the completion writes the part again',
  async () => {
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
      assert.deepEqual((complete.mock.calls[0] as unknown[]).slice(0, 2), [
        { key: 'local-writer', uploadId: 'native' },
        [{ partNumber: 1, etag: 'part-one', sizeBytes: 3 }],
      ]);
    } finally {
      deadline.stop();
      release.resolve(undefined);
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t204] multipart probing cancels an oversized range response after its prefix',
  async () => {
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
  },
);

/** An upload of 3 bytes with native parts of 3 bytes in a memory store, its bytes appended. */
const nativeUploadOf = async (
  id: string,
): Promise<{
  readonly store: ReturnType<typeof memoryChunkStore>;
  readonly record: ChunkedUploadRecord;
}> => {
  const store = memoryChunkStore();
  const record: ChunkedUploadRecord = {
    id,
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: 3,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart: { key: id, uploadId: 'native', partBytes: 3 },
  };
  await store.create(record);
  const isAppended = await store.append(id, {
    startBytes: 0,
    bytes: new Uint8Array([1, 2, 3]),
    digest: 'd',
    expiresAtMs: 10_000,
  });
  assert.equal(isAppended, true);
  const uploaded = await store.find(id);
  assert.ok(uploaded);
  return { store, record: uploaded };
};

test.skipIf(IS_DIST)(
  '[file-t221] a store whose markAssembled answers nothing stops the completion with a developer error, never a 423',
  async () => {
    const { store, record } = await nativeUploadOf('void-mark');
    Object.defineProperty(store, 'markAssembled', { value: () => Promise.resolve(undefined) });
    assert.equal(await store.claim(record.id, 0, 100, 'final'), true);
    const claimed = await store.find(record.id);
    assert.ok(claimed?.multipart);
    const uploader = {
      name: 'main',
      store,
      target: { putPart: () => Promise.resolve({ partNumber: 1, etag: 'e', sizeBytes: 3 }) },
      settings: { completionLeaseMs: 1_000 },
    } as unknown as ChunkedUploader;
    const deadline = new StallDeadline(1_000);
    try {
      await assert.rejects(
        partCutter.assemble(uploader, claimed, claimed.multipart, { headBytes: 3, deadline }),
        (e: unknown) =>
          e instanceof DeveloperError && e.code === 'leyyo.file.chunked.store-answer-not-boolean',
      );
    } finally {
      deadline.stop();
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t224] a part write left behind at a stall is waited for before the same part is written again',
  async () => {
    const { store, record } = await nativeUploadOf('late-part');
    assert.ok(record.multipart);
    const parts = store.parts.bind(store);
    let partReads = 0;
    Object.defineProperty(store, 'parts', {
      value: (id: string) => {
        partReads++;
        return parts(id);
      },
    });
    const events: string[] = [];
    const late = Promise.withResolvers<undefined>();
    const write = vi
      .fn()
      .mockImplementationOnce(async () => {
        events.push('first write');
        await late.promise;
        events.push('first write landed');
        return { partNumber: 1, etag: 'late', sizeBytes: 3 };
      })
      .mockImplementation(() => {
        events.push('second write');
        return Promise.resolve({ partNumber: 1, etag: 'current', sizeBytes: 3 });
      });
    const uploader = {
      name: 'main',
      store,
      target: { putPart: write },
      settings: { completionLeaseMs: 60_000 },
    } as unknown as ChunkedUploader;
    const first = new StallDeadline(60_000);
    const cutting = partCutter.cut(uploader, record, record.multipart, {
      isLast: false,
      deadline: first,
    });
    const failed = assert.rejects(cutting, (e: unknown) => e instanceof ChunkedUploadStalledError);
    await testTool.until(() => events.length === 1);
    // The write is left behind, as at a stall.
    first.cancel(new ChunkedUploadStalledError({ stallMs: 60_000 }));
    await failed;
    const second = new StallDeadline(60_000);
    try {
      const again = partCutter.cut(uploader, record, record.multipart, {
        isLast: false,
        deadline: second,
      });
      // The second cut reads the part (two reads of the kept parts each), then waits: it never
      // writes over the late write.
      await testTool.until(() => partReads === 4);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(events, ['first write']);
      late.resolve(undefined);
      const kept = await again;
      assert.deepEqual(events, ['first write', 'first write landed', 'second write']);
      assert.equal(kept[0]?.etag, 'current');
    } finally {
      first.stop();
      second.stop();
      late.resolve(undefined);
    }
  },
);

/** An upload of native parts of 3 bytes with `bytes` appended, and a fake bucket that records its part writes. */
const partUploadOf = async (
  id: string,
  bytes: readonly number[],
  store = memoryChunkStore(),
): Promise<{
  readonly store: ReturnType<typeof memoryChunkStore>;
  readonly record: ChunkedUploadRecord;
}> => {
  await store.create({
    id,
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'caller',
    // Longer than what the tests append: a cut reads the appended bytes, not the declared length.
    lengthBytes: 64,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 10_000,
    multipart: { key: id, uploadId: 'native', partBytes: 3 },
  });
  assert.equal(
    await store.append(id, {
      startBytes: 0,
      bytes: new Uint8Array(bytes),
      digest: 'd',
      expiresAtMs: 10_000,
    }),
    true,
  );
  const record = await store.find(id);
  assert.ok(record);
  return { store, record };
};

test.skipIf(IS_DIST)(
  '[file-t277] the parts of an upload are read into one buffer, its own, given up when the upload ends',
  async () => {
    const one = await partUploadOf('reuse-one', [1, 2, 3, 4, 5, 6, 7, 8]);
    // The second upload of the same uploader, in the same store.
    const other = await partUploadOf('reuse-other', [9, 9, 9], one.store);
    assert.ok(one.record.multipart);
    assert.ok(other.record.multipart);
    // What the bucket saw at each write: the buffer behind the bytes, and a copy of them.
    const writes: {
      readonly key: string;
      readonly buffer: ArrayBufferLike;
      readonly seen: number[];
    }[] = [];
    const target = {
      putPart: (upload: { key: string }, partNumber: number, bytes: Uint8Array) => {
        writes.push({ key: upload.key, buffer: bytes.buffer, seen: [...bytes] });
        return Promise.resolve({
          partNumber,
          etag: `e${String(partNumber)}`,
          sizeBytes: bytes.length,
        });
      },
      abortMultipart: () => Promise.resolve(),
    };
    const uploaderOf = (store: ReturnType<typeof memoryChunkStore>): ChunkedUploader =>
      ({
        name: 'main',
        store,
        target,
        settings: { completionLeaseMs: 60_000 },
      }) as unknown as ChunkedUploader;
    const deadline = new StallDeadline(60_000);
    try {
      const uploader = uploaderOf(one.store);
      // Two whole parts while the chunks arrive, then the short last one at the completion.
      await partCutter.cut(uploader, one.record, one.record.multipart, { isLast: false, deadline });
      await partCutter.cut(uploader, other.record, other.record.multipart, {
        isLast: false,
        deadline,
      });
      const parts = await partCutter.cut(uploader, one.record, one.record.multipart, {
        isLast: true,
        deadline,
      });
      const mine = writes.filter((w) => w.key === 'reuse-one');
      assert.deepEqual(
        mine.map((w) => w.seen),
        [
          [1, 2, 3],
          [4, 5, 6],
          [7, 8],
        ],
      );
      assert.deepEqual(
        parts.map((p) => p.endBytes),
        [3, 6, 8],
      );
      // One buffer for every part of the upload, the last part a view of it.
      assert.equal(mine[1]?.buffer, mine[0]?.buffer);
      assert.equal(mine[2]?.buffer, mine[0]?.buffer);
      // Never the buffer of another upload.
      const others = writes.filter((w) => w.key === 'reuse-other');
      assert.equal(others.length, 1);
      assert.notEqual(others[0]?.buffer, mine[0]?.buffer);
      // Given up with the upload: a part written again after the last one starts from a new buffer.
      assert.equal(
        await one.store.append('reuse-one', {
          startBytes: 8,
          bytes: new Uint8Array([10, 11, 12]),
          digest: 'd',
          expiresAtMs: 10_000,
        }),
        true,
      );
      const grown = await one.store.find('reuse-one');
      assert.ok(grown?.multipart);
      await partCutter.cut(uploader, grown, grown.multipart, { isLast: false, deadline });
      const after = writes.filter((w) => w.key === 'reuse-one').at(-1);
      assert.deepEqual(after?.seen, [10, 11, 12]);
      assert.notEqual(after.buffer, mine[0]?.buffer);
      // And with a removed upload: the buffer kept by the write above is not the next one's.
      await partCutter.discard(uploader, grown);
      assert.equal(
        await one.store.append('reuse-one', {
          startBytes: 11,
          bytes: new Uint8Array([13, 14, 15]),
          digest: 'd',
          expiresAtMs: 10_000,
        }),
        true,
      );
      const last = await one.store.find('reuse-one');
      assert.ok(last?.multipart);
      await partCutter.cut(uploader, last, last.multipart, { isLast: false, deadline });
      assert.notEqual(writes.at(-1)?.buffer, after.buffer);
    } finally {
      deadline.stop();
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t278] a part write that failed or was left behind at a stall keeps its buffer to itself: the next part gets a new one',
  async () => {
    const { store, record } = await partUploadOf('reuse-failed', [1, 2, 3, 4, 5, 6]);
    const { multipart } = record;
    assert.ok(multipart);
    const seen: Uint8Array[] = [];
    const late = Promise.withResolvers<undefined>();
    const write = vi
      .fn()
      .mockImplementationOnce((_upload: unknown, _partNumber: number, bytes: Uint8Array) => {
        // A write that succeeds: its buffer is the upload's from here on.
        seen.push(bytes);
        return Promise.resolve({ partNumber: 1, etag: 'e1', sizeBytes: 3 });
      })
      .mockImplementationOnce((_upload: unknown, _partNumber: number, bytes: Uint8Array) => {
        // A write that fails (a timeout, an abort of the driver).
        seen.push(bytes);
        return Promise.reject(new ServiceUnavailableError({ op: 'putPart' }));
      })
      .mockImplementationOnce(async (_upload: unknown, _partNumber: number, bytes: Uint8Array) => {
        // A write that hangs past its stall and still reads its bytes afterwards.
        seen.push(bytes);
        await late.promise;
        return { partNumber: 2, etag: 'late', sizeBytes: bytes.length };
      })
      .mockImplementation((_upload: unknown, partNumber: number, bytes: Uint8Array) => {
        seen.push(bytes);
        return Promise.resolve({ partNumber, etag: 'current', sizeBytes: bytes.length });
      });
    const uploader = {
      name: 'main',
      store,
      target: { putPart: write },
      // Short: the wait for the late write of the same part number is half of it.
      settings: { completionLeaseMs: 40 },
    } as unknown as ChunkedUploader;
    const cutOf = (
      deadline: InstanceType<typeof StallDeadline>,
    ): ReturnType<typeof partCutter.cut> =>
      partCutter.cut(uploader, record, multipart, { isLast: false, deadline });
    const failing = new StallDeadline(60_000);
    const hanging = new StallDeadline(60_000);
    const passing = new StallDeadline(60_000);
    try {
      // Part 1 is written, part 2 fails.
      await assert.rejects(cutOf(failing), (e: unknown) => e instanceof ServiceUnavailableError);
      assert.equal(seen.length, 2);
      assert.equal(seen[1]?.buffer, seen[0]?.buffer);
      // Part 2 again: not the buffer of the failed write. It hangs; the cut is left at its stall.
      const hung = cutOf(hanging);
      const stalled = assert.rejects(hung, (e: unknown) => e instanceof ChunkedUploadStalledError);
      await testTool.until(() => seen.length === 3);
      assert.notEqual(seen[2]?.buffer, seen[1]?.buffer);
      hanging.cancel(new ChunkedUploadStalledError({ stallMs: 60_000 }));
      await stalled;
      // Part 2 once more, while the hung write still has its bytes: a new buffer again, and the
      // bytes of the hung write stay as they were.
      await cutOf(passing);
      assert.equal(seen.length, 4);
      assert.notEqual(seen[3]?.buffer, seen[2]?.buffer);
      assert.notEqual(seen[3]?.buffer, seen[1]?.buffer);
      assert.deepEqual([...(seen[2] ?? [])], [4, 5, 6]);
      assert.deepEqual([...(seen[3] ?? [])], [4, 5, 6]);
    } finally {
      late.resolve(undefined);
      failing.stop();
      hanging.stop();
      passing.stop();
    }
  },
);
