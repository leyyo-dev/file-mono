import type { Readable } from 'node:stream';
import { once } from 'node:events';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { BaseError, config, Output, provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { testKit, type TestApp } from '@leyyo/test';
import {
  chunkStores,
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkCompletion,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

/** A chunk of these tests: 64 KiB, so a write into the bucket waits for its reader. */
const CHUNK = 65_536;

/** The longest a request waits for its answer: a hang fails the test instead of the run. */
const REQUEST_MS = 10_000;

const tus = { 'Tus-Resumable': '1.0.0' };

/** A file of three chunks, as the frame photo of the site. */
const FILE = Buffer.alloc(2 * CHUNK + 22_528, 7);

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Without `owner`, as a route of a service on a developer machine without its login. */
@Controller({ path: '/frames' })
class FrameController {
  @ChunkedUpload({ chunkSizeBytes: CHUNK, keyOf: (u) => `frames/${u.id}.bin` })
  @Output('unknown')
  uploaded(file: ChunkedFile): Promise<{ key?: string; sizeBytes: number }> {
    return Promise.resolve({
      ...(file.key === undefined ? {} : { key: file.key }),
      sizeBytes: file.sizeBytes,
    });
  }
}

/**
 * The uploader of a case: a memory store and a memory bucket, connected or not. With `stallMs`
 * the bucket's put never reads its body (it gives up only when the body is destroyed), and the
 * completion lease of the uploader is `stallMs`. Other stall modes hold the chunk read or the native put result.
 */
const attach = async (
  isConnected: boolean,
  stallMs?: number,
  stall: 'no-read' | 'deaf' | 'after-body' | 'before-body' = 'no-read',
): Promise<void> => {
  const bucket = BucketMemory.create('frames').configure({}).attach();
  if (isConnected) {
    await bucket.connect();
  }
  if (stallMs !== undefined) {
    Object.defineProperty(bucket, 'put', {
      value: async (_key: string, body: Readable): Promise<void> => {
        if (stall === 'after-body') {
          const ended = once(body, 'end');
          body.resume();
          await ended;
        }
        await new Promise<void>((_resolve, reject) => {
          if (stall !== 'no-read') {
            return;
          }
          body.once('close', () => {
            reject(new Error('the body was destroyed'));
          });
        });
      },
    });
  }
  const store = memoryChunkStore();
  if (stall === 'before-body') {
    Object.defineProperty(store, 'chunks', {
      value: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
        }),
      }),
    });
  }
  chunkStores.attach('main', store);
  const setup = ChunkedUploader.create().target('frames');
  (stallMs === undefined ? setup : setup.options({ completionLeaseMs: stallMs })).attach();
};

describe('a route without an owner, over real HTTP', () => {
  afterEach(async () => {
    await httpServer.close();
    httpServer.$testReset();
    provider.$testClear('http-server');
    config.$testReset();
    await chunkedUploaders.stop();
    chunkedUploaders.$testReset();
    buckets.$testReset();
  });

  const send = async (
    isConnected: boolean,
    stallMs?: number,
    stall: 'no-read' | 'deaf' | 'after-body' | 'before-body' = 'no-read',
  ): Promise<Response[]> => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'development' })] });
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    await attach(isConnected, stallMs, stall);
    await chunkedUploaders.start();
    httpServer.mount({ controllers: [FrameController] });
    const base = `http://127.0.0.1:${String((await server.listen()).port)}`;
    const signal = (): AbortSignal => AbortSignal.timeout(REQUEST_MS);
    const created = await fetch(`${base}/frames`, {
      method: 'POST',
      signal: signal(),
      headers: { ...tus, 'Upload-Length': String(FILE.length) },
    });
    const url = new URL(created.headers.get('location') ?? '', base).toString();
    const answers: Response[] = [created];
    for (let offset = 0; offset < FILE.length; offset += CHUNK) {
      if (offset > 0) {
        await fetch(url, { method: 'HEAD', signal: signal(), headers: tus });
      }
      answers.push(
        await fetch(url, {
          method: 'PATCH',
          signal: signal(),
          headers: {
            ...tus,
            'Content-Type': 'application/offset+octet-stream',
            'Upload-Offset': String(offset),
          },
          body: FILE.subarray(offset, offset + CHUNK),
        }),
      );
    }
    return answers;
  };

  test('[file-t66] every PATCH answers; a bucket whose put fails answers its error instead of hanging', async () => {
    const done = await send(true);
    testMatch.same(
      done.map((r) => r.status),
      [201, 204, 204, 200],
    );
    await chunkedUploaders.stop();
    chunkedUploaders.$testReset();
    await httpServer.close();
    httpServer.$testReset();
    provider.$testClear('http-server');
    buckets.$testReset();
    // The bucket was never connected: its put fails before it reads a byte (it hung before).
    const failed = await send(false);
    assert.equal(failed.at(-1)?.status, 503);
  });

  test('[file-t165] a put that never reads its body holds the completion no longer than completionLeaseMs', async () => {
    const startedMs = Date.now();
    const answers = await send(true, 300);
    const last = answers.at(-1);
    assert.equal(last?.status, 504);
    assert.ok(Date.now() - startedMs < REQUEST_MS / 2);
  });

  test('[file-t193] a chunk read that never answers still times out', async () => {
    const startedMs = Date.now();
    const answers = await send(true, 300, 'before-body');
    const last = answers.at(-1);
    assert.equal(last?.status, 504);
    assert.ok(Date.now() - startedMs < REQUEST_MS / 2);
  });

  test('[file-t192] a put that reads all bytes and withholds its result still times out', async () => {
    const startedMs = Date.now();
    const answers = await send(true, 300, 'after-body');
    const last = answers.at(-1);
    assert.equal(last?.status, 504);
    assert.ok(Date.now() - startedMs < REQUEST_MS / 2);
  });

  test('[file-t172] a put that ignores stream destruction still releases the completion wait', async () => {
    const startedMs = Date.now();
    const answers = await send(true, 300, 'deaf');
    const last = answers.at(-1);
    assert.equal(last?.status, 504);
    assert.ok(Date.now() - startedMs < REQUEST_MS / 2);
  });
});

describe('a route without an owner, through inject', () => {
  let app: TestApp | undefined;
  afterEach(async () => {
    await app?.stop();
    app = undefined;
    await chunkedUploaders.stop();
    chunkedUploaders.$testReset();
    buckets.$testReset();
  });

  /** Sends the file in its chunks; `form` says how a chunk is given to the in-memory server. */
  const sendAll = async (
    form: 'body' | 'rawBody',
  ): Promise<{ status: number; body: unknown }[]> => {
    app = await testKit.app({
      config: { DEPLOY_ENV: 'development' },
      setup: () => attach(true),
    });
    const created = await app.inject({
      method: 'POST',
      path: '/frames',
      headers: { ...tus, 'Upload-Length': String(FILE.length) },
    });
    const path = String(created.headers['Location'] ?? '');
    const answers: { status: number; body: unknown }[] = [];
    for (let offset = 0; offset < FILE.length; offset += CHUNK) {
      const chunk = new Uint8Array(FILE.subarray(offset, offset + CHUNK));
      const reply = await app.inject({
        method: 'PATCH',
        path,
        headers: {
          ...tus,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': String(offset),
        },
        ...(form === 'body' ? { body: chunk } : { rawBody: chunk }),
      });
      answers.push({ status: reply.status, body: reply.body });
    }
    return answers;
  };

  test('[file-t67] chunks sent as bytes complete the upload; the last answer holds its key', async () => {
    const answers = await sendAll('body');
    testMatch.same(
      answers.map((a) => a.status),
      [204, 204, 200],
    );
    testMatch.like(answers.at(-1)?.body, { sizeBytes: FILE.length });
  });

  test('[file-t68] chunks sent as rawBody are read as bytes, never as the text the server makes of them', async () => {
    const answers = await sendAll('rawBody');
    testMatch.same(
      answers.map((a) => a.status),
      [204, 204, 200],
    );
    const key = (answers.at(-1)?.body as { key: string }).key;
    assert.equal(sha(await buckets.get('frames').read(key)), sha(FILE));
  });
});

/** Fails its first completion, as a handler whose database is down. */
const flaky = { failNext: true };

@Controller({ path: '/flaky-frames' })
class FlakyFrameController {
  @ChunkedUpload({ chunkSizeBytes: CHUNK, keyOf: (u) => `flaky/${u.id}.bin` })
  @Output('unknown')
  uploaded(file: ChunkedFile): Promise<{ sizeBytes: number }> {
    if (flaky.failNext) {
      flaky.failNext = false;
      return Promise.reject(new BaseError('a broken handler'));
    }
    return Promise.resolve({ sizeBytes: file.sizeBytes });
  }
}

describe('a failed completion', () => {
  let app: TestApp | undefined;
  afterEach(async () => {
    await app?.stop();
    app = undefined;
    await chunkedUploaders.stop();
    chunkedUploaders.$testReset();
    buckets.$testReset();
  });

  test('[file-t223] deletes its object while it still holds the claim, then gives the upload back', async () => {
    // The application sees every controller the file loaded; this one holds the route.
    assert.equal(typeof FlakyFrameController, 'function');
    const steps: string[] = [];
    app = await testKit.app({
      config: { DEPLOY_ENV: 'development' },
      setup: async () => {
        const bucket = BucketMemory.create('frames').configure({}).attach();
        await bucket.connect();
        const remove = bucket.delete.bind(bucket);
        Object.defineProperty(bucket, 'delete', {
          value: (key: string) => {
            steps.push('delete');
            return remove(key);
          },
        });
        const store = memoryChunkStore();
        const settle = store.settleCompletion.bind(store);
        Object.defineProperty(store, 'settleCompletion', {
          value: (id: string, claim: string, outcome: ChunkCompletion) => {
            steps.push(outcome.kind);
            return settle(id, claim, outcome);
          },
        });
        chunkStores.attach('main', store);
        ChunkedUploader.create().target('frames').attach();
      },
    });
    const bytes = new Uint8Array(FILE.subarray(0, CHUNK));
    const created = await app.inject({
      method: 'POST',
      path: '/flaky-frames',
      headers: { ...tus, 'Upload-Length': String(bytes.length) },
    });
    const path = String(created.headers['Location'] ?? '');
    const patch = () =>
      app?.inject({
        method: 'PATCH',
        path,
        headers: {
          ...tus,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
        },
        body: bytes,
      });
    flaky.failNext = true;
    assert.equal((await patch())?.status, 500);
    assert.deepEqual(steps, ['delete', 'release']);
    const id = path.split('/').at(-1) ?? '';
    assert.equal(await buckets.get('frames').exists(`flaky/${id}.bin`), false);
    // The repeat of the last chunk completes it again.
    assert.equal((await patch())?.status, 200);
  });
});
