import { strict as assert } from 'node:assert';
import * as nodeFs from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { beforeAll, onTestFinished, test, vi } from 'vitest';
import { ConflictError, GatewayTimeoutError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketMemory } from '@leyyo/bucket/testing';
import {
  ChunkedUploadBusyError,
  ChunkedUploadCorruptError,
  ChunkedUploadStalledError,
  CHUNKED_BUFFER_MAX_BYTES,
  ChunkedUploadTooLargeError,
  type ChunkedUploadRecord,
  type ChunkStore,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';
import type { AssemblyTarget, chunkAssembler as chunkAssemblerOfSource } from '../src/assembler.ts';

// The assembler is internal: this file runs on the sources only (see CONTRIBUTING.md). Under `dist` a
// static import would register the package's classes a second time beside the built copy.
const IS_DIST = process.env['LEYYO_TEST_MODE'] === 'dist';
let chunkAssembler: typeof chunkAssemblerOfSource;

beforeAll(async () => {
  if (!IS_DIST) {
    ({ chunkAssembler } = await import('../src/assembler.ts'));
  }
});

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof nodeFs>();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

const record: ChunkedUploadRecord = {
  id: 'local-assembly',
  uploader: 'main',
  route: 'Files.upload',
  callerKey: 'caller',
  lengthBytes: 3,
  offsetBytes: 3,
  metadata: {},
  state: 'completing',
  createdAtMs: 0,
  expiresAtMs: 10_000,
};

function target(
  tempDir: string,
  completionLeaseMs: number,
  chunks: AsyncIterable<Uint8Array>,
): AssemblyTarget {
  return {
    form: 'path',
    uploader: { settings: { tempDir, completionLeaseMs }, store: { chunks: () => chunks } },
  } as unknown as AssemblyTarget;
}

test.skipIf(IS_DIST)(
  '[file-t194] a write stream failure rejects even while the chunk iterator is idle',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leyyo-assembly-'));
    const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
    const out = new Writable();
    const open = vi
      .mocked(nodeFs.createWriteStream)
      .mockReturnValueOnce(out as unknown as nodeFs.WriteStream);
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({ next: () => pending.promise }),
    };
    const assembling = chunkAssembler.assemble(target(dir, 2_000, input), record, 16);
    const rejected = assert.rejects(assembling, /injected disk failure/);
    try {
      await testTool.until(() => open.mock.calls.length > 0);
      out.destroy(new Error('injected disk failure'));
      await rejected;
    } finally {
      pending.resolve({ done: true, value: undefined });
      open.mockClear();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t195] a stalled chunk read times out and releases its temporary file',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leyyo-assembly-'));
    const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({ next: () => pending.promise }),
    };
    try {
      await assert.rejects(chunkAssembler.assemble(target(dir, 100, input), record, 16), {
        name: 'ChunkedUploadStalledError',
      });
      await testTool.until(async () => (await readdir(dir)).length === 0);
    } finally {
      pending.resolve({ done: true, value: undefined });
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t200] buffer assembly preserves ordered bytes and refuses incomplete or oversized chunk data',
  async () => {
    const assemble = (chunks: readonly Uint8Array[]) =>
      chunkAssembler.assemble(
        {
          ...target(
            '',
            1_000,
            (async function* input(): AsyncGenerator<Uint8Array> {
              yield* await Promise.resolve(chunks);
            })(),
          ),
          form: 'buffer',
        },
        record,
        2,
      );
    const first = new Uint8Array([1, 2]);
    const second = new Uint8Array([3]);
    const result = await assemble([first, second]);
    assert.deepEqual(result.bytes, new Uint8Array([1, 2, 3]));
    assert.deepEqual(result.head, first);
    assert.equal(result.sizeBytes, 3);
    assert.equal(result.head.buffer, result.bytes.buffer);
    await assert.rejects(assemble([first]), { name: 'ChunkedUploadCorruptError' });
    await assert.rejects(assemble([first, first]), { name: 'ChunkedUploadCorruptError' });
  },
);

test.skipIf(IS_DIST)(
  '[file-t201] buffer assembly times out even when the iterator ignores return',
  async () => {
    const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
    const returning = vi.fn(() => pending.promise);
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({ next: () => pending.promise, return: returning }),
    };
    try {
      await assert.rejects(
        chunkAssembler.assemble({ ...target('', 100, input), form: 'buffer' }, record, 16),
        { name: 'ChunkedUploadStalledError' },
      );
      assert.equal(returning.mock.calls.length, 1);
    } finally {
      pending.resolve({ done: true, value: undefined });
    }
  },
);

test.skipIf(IS_DIST)(
  '[file-t206] the completion lease bounds each stall, not a slow upload that keeps progressing',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const gates = [0, 1, 2, 3].map(() => Promise.withResolvers<undefined>());
    const input = (async function* slow(): AsyncGenerator<Uint8Array> {
      for (const [index, gate] of gates.entries()) {
        await gate.promise;
        yield new Uint8Array([index]);
      }
    })();
    const assembling = chunkAssembler.assemble(
      { ...target('', 100, input), form: 'buffer' },
      { ...record, lengthBytes: 4, offsetBytes: 4 },
      2,
    );
    // 240 ms in all, past the lease of 100 ms, but never 100 ms without a chunk.
    for (const gate of gates) {
      await vi.advanceTimersByTimeAsync(60);
      gate.resolve(undefined);
    }
    const result = await assembling;
    assert.deepEqual(result.bytes, new Uint8Array([0, 1, 2, 3]));

    // A stall of the lease fails with the error of the package: 504, never a native error.
    const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
    onTestFinished(() => {
      pending.resolve({ done: true, value: undefined });
    });
    const stalled = chunkAssembler.assemble(
      {
        ...target('', 100, { [Symbol.asyncIterator]: () => ({ next: () => pending.promise }) }),
        form: 'buffer',
      },
      record,
      2,
    );
    const rejected = assert.rejects(stalled, (e: unknown) => {
      assert.ok(e instanceof ChunkedUploadStalledError);
      assert.ok(e instanceof GatewayTimeoutError);
      return true;
    });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
  },
);

test.skipIf(IS_DIST)(
  '[file-t207] chunks that do not add up to the length are ChunkedUploadCorruptError (409); a buffer past its limit is too large',
  async () => {
    const assemble = (lengthBytes: number, chunks: readonly Uint8Array[]) =>
      chunkAssembler.assemble(
        {
          ...target(
            '',
            1_000,
            (async function* input(): AsyncGenerator<Uint8Array> {
              yield* await Promise.resolve(chunks);
            })(),
          ),
          form: 'buffer',
        },
        { ...record, lengthBytes, offsetBytes: lengthBytes },
        2,
      );
    const corrupt = (e: unknown): boolean => {
      assert.ok(e instanceof ChunkedUploadCorruptError);
      assert.ok(e instanceof ConflictError);
      return true;
    };
    await assert.rejects(assemble(3, [new Uint8Array([1])]), corrupt);
    await assert.rejects(assemble(1, [new Uint8Array([1, 2])]), corrupt);
    await assert.rejects(assemble(-1, []), corrupt);
    await assert.rejects(
      assemble(CHUNKED_BUFFER_MAX_BYTES + 1, []),
      (e: unknown) => e instanceof ChunkedUploadTooLargeError,
    );
  },
);

/**
 * A claimed upload of four 1-byte chunks in a memory store, and a target whose chunks wait at
 * gates: the test opens one after another.
 */
const claimedOf = async (
  id: string,
): Promise<{
  readonly store: ChunkStore;
  readonly target: AssemblyTarget;
  readonly claimed: ChunkedUploadRecord;
  readonly gates: readonly PromiseWithResolvers<undefined>[];
}> => {
  const store = memoryChunkStore();
  const upload = { ...record, id, state: 'uploading' as const, lengthBytes: 4, offsetBytes: 0 };
  await store.create(upload);
  for (const start of [0, 1, 2, 3]) {
    await store.append(id, {
      startBytes: start,
      bytes: new Uint8Array([start]),
      digest: String(start),
      expiresAtMs: Date.now() + 60_000,
    });
  }
  assert.equal(await store.claim(id, Date.now(), Date.now() + 100, 'holder'), true);
  const claimed = await store.find(id);
  assert.ok(claimed);
  const gates = [0, 1, 2, 3].map(() => Promise.withResolvers<undefined>());
  const gated: ChunkStore = Object.assign(Object.create(store) as ChunkStore, {
    chunks: async function* slow(): AsyncGenerator<Uint8Array> {
      for (const [index, gate] of gates.entries()) {
        await gate.promise;
        yield new Uint8Array([index]);
      }
    },
  });
  const target = {
    form: 'buffer',
    uploader: {
      name: 'main',
      store: gated,
      settings: { tempDir: '', completionLeaseMs: 100 },
      now: () => Promise.resolve(Date.now()),
    },
  } as unknown as AssemblyTarget;
  return { store, target, claimed, gates };
};

test.skipIf(IS_DIST)(
  '[file-t219] an assembly that keeps progressing past the lease renews its claim; a lost claim stops it with 423',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const kept = await claimedOf('renewed');
    const assembling = chunkAssembler.assemble(kept.target, kept.claimed, 2);
    // 240 ms in all, past the lease of 100 ms; the claim moves on with the chunks.
    for (const [index, gate] of kept.gates.entries()) {
      await vi.advanceTimersByTimeAsync(60);
      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      if (index >= 2) {
        // Past the first lease: a retry, a HEAD or a removal cannot take the upload.
        assert.equal(
          await kept.store.claim('renewed', Date.now(), Date.now() + 100, 'retry'),
          false,
        );
        assert.equal(await kept.store.removeInactive('renewed', Date.now()), undefined);
      }
    }
    assert.deepEqual((await assembling).bytes, new Uint8Array([0, 1, 2, 3]));
    const found = await kept.store.find('renewed');
    assert.equal(found?.completionClaim, 'holder');
    assert.ok((found.claimedUntilMs ?? 0) > Date.now());

    // Another call took the claim over (it ran out): the next renewal stops the assembly.
    const lost = await claimedOf('lost');
    const stopped = chunkAssembler.assemble(lost.target, lost.claimed, 2);
    const rejected = assert.rejects(stopped, (e: unknown) => e instanceof ChunkedUploadBusyError);
    await lost.store.release('lost');
    assert.equal(await lost.store.claim('lost', Date.now(), Date.now() + 100, 'thief'), true);
    for (const gate of lost.gates) {
      await vi.advanceTimersByTimeAsync(60);
      gate.resolve(undefined);
    }
    await rejected;
    assert.equal((await lost.store.find('lost'))?.completionClaim, 'thief');
  },
);

test.skipIf(IS_DIST)(
  '[file-t220] the path and bucket forms refuse chunks short of or past the length (409) and leave no file or object',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leyyo-assembly-'));
    const bucket = BucketMemory.create('length-check').configure({}).attach();
    await bucket.connect();
    onTestFinished(async () => {
      await bucket.close();
      await rm(dir, { recursive: true, force: true });
    });
    const input = (chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> =>
      (async function* given(): AsyncGenerator<Uint8Array> {
        yield* await Promise.resolve(chunks);
      })();
    const corrupt = (e: unknown): boolean => {
      assert.ok(e instanceof ChunkedUploadCorruptError);
      assert.ok(e instanceof ConflictError);
      return true;
    };
    for (const chunks of [
      [new Uint8Array([1, 2])],
      [new Uint8Array([1, 2]), new Uint8Array([3, 4])],
    ]) {
      await assert.rejects(
        chunkAssembler.assemble(target(dir, 1_000, input(chunks)), record, 2),
        corrupt,
      );
      assert.deepEqual(await readdir(dir), []);
      const inBucket = {
        form: 'bucket',
        uploader: {
          target: bucket,
          settings: { tempDir: dir, completionLeaseMs: 1_000 },
          store: { chunks: () => input(chunks) },
        },
      } as unknown as AssemblyTarget;
      await assert.rejects(chunkAssembler.assemble(inBucket, record, 2), corrupt);
      assert.equal(await bucket.exists(record.id), false);
    }
    const whole = await chunkAssembler.assemble(
      target(dir, 1_000, input([new Uint8Array([1, 2]), new Uint8Array([3])])),
      record,
      2,
    );
    assert.equal(whole.sizeBytes, 3);
  },
);
