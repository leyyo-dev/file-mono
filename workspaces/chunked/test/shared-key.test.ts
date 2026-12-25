import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ForbiddenError, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  chunkStores,
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

const MIB = 1024 * 1024;
const PDF = Buffer.from('%PDF-1.7\n%new report\n%%EOF\n');
const tus = { 'Tus-Resumable': '1.0.0' };

/** What the handler does with the next file. */
const handler: { fail: boolean; keys: (string | undefined)[] } = { fail: false, keys: [] };

@Controller({ path: '/reports' })
class ReportController {
  /** Every upload goes to one key. */
  @ChunkedUpload({ chunkSizeBytes: 8 * MIB, keyOf: () => 'reports/latest.pdf' })
  @Output('unknown')
  uploaded(file: ChunkedFile): Promise<{ key: string | undefined }> {
    handler.keys.push(file.key);
    if (handler.fail) {
      return Promise.reject(new ForbiddenError());
    }
    return Promise.resolve({ key: file.key });
  }
}

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
  buckets.$testReset();
  handler.fail = false;
  handler.keys = [];
});

/** A server with the route, a memory store and a memory bucket. */
const start = async () => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  const bucket = BucketMemory.create('reports').configure({}).attach();
  await bucket.connect();
  const store = memoryChunkStore();
  chunkStores.attach('main', store);
  ChunkedUploader.create().target('reports').attach();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [ReportController] });
  const base = `http://127.0.0.1:${String((await server.listen()).port)}`;
  return { base, bucket, store };
};

/** Creates an upload of `bytes`; its address. */
const create = async (base: string, bytes: Uint8Array, type: string): Promise<string> => {
  const created = await fetch(`${base}/reports`, {
    method: 'POST',
    headers: {
      ...tus,
      'Upload-Length': String(bytes.length),
      'Upload-Metadata': `filetype ${Buffer.from(type).toString('base64')}`,
    },
  });
  assert.equal(created.status, 201);
  return new URL(created.headers.get('location') ?? '', base).toString();
};

/** Sends `bytes` as one chunk at `offset`. */
const send = (url: string, bytes: Uint8Array, offset = 0): Promise<Response> =>
  fetch(url, {
    method: 'PATCH',
    headers: {
      ...tus,
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Offset': String(offset),
    },
    body: Buffer.from(bytes),
  });

/** The id of an upload in its address. */
const idOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);

/** A PDF of 6 MiB: more than one native part. */
const largePdf = (): Uint8Array => {
  const bytes = new Uint8Array(6 * MIB).fill(0x20);
  bytes.set(PDF);
  return bytes;
};

describe('uploads whose keyOf gives a key others share', () => {
  test('[file-t321] content that breaks its declared type leaves the file of an earlier upload in place, native parts or not', async () => {
    const { base, bucket } = await start();
    const earlier = Buffer.from('%PDF-1.7\n%the earlier report\n%%EOF\n');
    await bucket.put('reports/latest.pdf', earlier, { contentType: 'application/pdf' });
    for (const bytes of [PDF, largePdf()]) {
      const url = await create(base, bytes, 'image/png');
      assert.equal((await send(url, bytes)).status, 422);
      assert.deepEqual(Buffer.from(await bucket.read('reports/latest.pdf')), earlier);
    }
    assert.deepEqual(
      (await bucket.list()).items.map((i) => i.key),
      ['reports/latest.pdf'],
    );
  });

  test('[file-t322] a finished upload replaces the shared file and leaves nothing staged; one whose handler failed completes on its repeat', async () => {
    const { base, bucket } = await start();
    for (const bytes of [PDF, largePdf()]) {
      await bucket.put('reports/latest.pdf', Buffer.from('earlier'));
      const url = await create(base, bytes, 'application/pdf');
      handler.fail = true;
      assert.equal((await send(url, bytes)).status, 403);
      assert.equal(await bucket.exists('reports/latest.pdf'), true);
      handler.fail = false;
      const res = await send(url, bytes);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { key: 'reports/latest.pdf' });
      const { items } = await bucket.list();
      assert.deepEqual(
        items.map((i) => [i.key, i.size]),
        [['reports/latest.pdf', bytes.length]],
      );
      const { contentType } = await bucket.stat('reports/latest.pdf');
      assert.equal(contentType, 'application/pdf');
    }
    assert.ok(handler.keys.every((key) => key === 'reports/latest.pdf'));
  });
});

describe('an upload whose completion died with its pod', () => {
  test('[file-t323] once the claim ran out, HEAD, the repeat of the last chunk and an empty chunk complete it', async () => {
    const { base, store } = await start();
    const claimOf = async (): Promise<string> => {
      const url = await create(base, PDF, 'application/pdf');
      const claim = vi.spyOn(store, 'claim').mockResolvedValueOnce(false);
      // The bytes are in; this pod gets no further.
      assert.equal((await send(url, PDF)).status, 423);
      claim.mockRestore();
      assert.equal(await store.claim(idOf(url), 0, 1, 'dead-pod'), true);
      return url;
    };
    const head = await claimOf();
    assert.equal((await fetch(head, { method: 'HEAD', headers: tus })).status, 200);
    assert.equal((await store.find(idOf(head)))?.state, 'done');
    assert.equal((await send(await claimOf(), PDF)).status, 200);
    assert.equal((await send(await claimOf(), new Uint8Array(0), PDF.length)).status, 200);
    assert.equal(handler.keys.length, 3);
  });

  test('[file-t324] a store that fails to take the upload back does not hide why the completion failed', async () => {
    const { base, store } = await start();
    const url = await create(base, PDF, 'application/pdf');
    handler.fail = true;
    const settle = vi
      .spyOn(store, 'settleCompletion')
      .mockRejectedValueOnce(new TypeError('the store is down'));
    const res = await send(url, PDF);
    settle.mockRestore();
    assert.equal(res.status, 403);
  });
});

describe('a completion that stalls', () => {
  test('[file-t325] the writes to the target bucket get a signal that is aborted at the stall', async () => {
    config.load({ sources: [testTool.source({})] });
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    const bucket = BucketMemory.create('reports').configure({}).attach();
    await bucket.connect();
    chunkStores.attach('main', memoryChunkStore());
    ChunkedUploader.create().target('reports').options({ completionLeaseMs: 1_000 }).attach();
    await chunkedUploaders.start();
    httpServer.mount({ controllers: [ReportController] });
    const base = `http://127.0.0.1:${String((await server.listen()).port)}`;
    const signals: (AbortSignal | undefined)[] = [];
    const put = vi.spyOn(bucket, 'put').mockImplementation((_key, _body, options) => {
      signals.push(options?.signal);
      return new Promise(() => undefined);
    });
    const complete = vi
      .spyOn(bucket, 'completeMultipart')
      .mockImplementation((_upload, _parts, options) => {
        signals.push(options?.signal);
        return new Promise(() => undefined);
      });
    for (const bytes of [PDF, largePdf()]) {
      const res = await send(await create(base, bytes, 'application/pdf'), bytes);
      assert.ok(res.status >= 500, String(res.status));
    }
    put.mockRestore();
    complete.mockRestore();
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [true, true],
    );
  }, 20_000);
});
