import { strict as assert } from 'node:assert';
import * as nodeFs from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { onTestFinished, test, vi } from 'vitest';
import { ConflictError, GatewayTimeoutError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  ChunkedUploadCorruptError,
  ChunkedUploadStalledError,
  ChunkedUploadTooLargeError,
} from '@leyyo/file-chunked';
import { chunkAssembler, type AssemblyTarget } from '../src/assembler.ts';
import { CHUNKED_BUFFER_MAX_BYTES } from '../src/chunked-file-form.ts';
import type { ChunkedUploadRecord } from '../src/store.ts';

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

test('[file-t194] a write stream failure rejects even while the chunk iterator is idle', async () => {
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
});

test('[file-t195] a stalled chunk read times out and releases its temporary file', async () => {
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
});

test('[file-t200] buffer assembly preserves ordered bytes and refuses incomplete or oversized chunk data', async () => {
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
});

test('[file-t201] buffer assembly times out even when the iterator ignores return', async () => {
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
});

test('[file-t206] the completion lease bounds each stall, not a slow upload that keeps progressing', async () => {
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
});

test('[file-t207] chunks that do not add up to the length are ChunkedUploadCorruptError (409); a buffer past its limit is too large', async () => {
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
});
