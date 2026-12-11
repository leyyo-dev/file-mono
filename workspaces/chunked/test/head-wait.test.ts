import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, Output, provider } from '@leyyo/core';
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

const CHUNK = 65_536;
const tus = { 'Tus-Resumable': '1.0.0' };

@Controller({ path: '/clips' })
class ClipController {
  @ChunkedUpload({ chunkSizeBytes: CHUNK, keyOf: (u) => `clips/${u.id}.bin` })
  @Output('unknown')
  uploaded(file: ChunkedFile): Promise<{ sizeBytes: number }> {
    return Promise.resolve({ sizeBytes: file.sizeBytes });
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
});

describe('the offset while a chunk is written', () => {
  test('[file-t232] HEAD waits for the chunk of its upload being written, so it answers the offset after it', async () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'development' })] });
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    const bucket = BucketMemory.create('clips').configure({}).attach();
    await bucket.connect();
    const store = memoryChunkStore();
    const append = store.append.bind(store);
    // A slow store: the bytes of the chunk land 200 ms after its PATCH arrived.
    Object.defineProperty(store, 'append', {
      value: async (...args: Parameters<typeof append>) => {
        await testTool.settle(200);
        return append(...args);
      },
    });
    chunkStores.attach('main', store);
    ChunkedUploader.create().target('clips').attach();
    await chunkedUploaders.start();
    httpServer.mount({ controllers: [ClipController] });
    const base = `http://127.0.0.1:${String((await server.listen()).port)}`;
    const created = await fetch(`${base}/clips`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(3 * CHUNK) },
    });
    const url = new URL(created.headers.get('location') ?? '', base).toString();
    const patched = fetch(url, {
      method: 'PATCH',
      headers: { ...tus, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0' },
      body: Buffer.alloc(CHUNK, 1),
    });
    // The PATCH is in its write, the store has not answered yet.
    await testTool.settle(80);
    const head = await fetch(url, { method: 'HEAD', headers: tus });
    assert.equal(head.headers.get('upload-offset'), String(CHUNK));
    assert.equal((await patched).status, 204);
  });
});
