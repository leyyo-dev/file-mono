import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { connect } from 'node:net';
import { config, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  chunkStores,
  ChunkedUpload,
  ChunkedUploadHost,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

const CHUNK = 65_536;
const tus = { 'Tus-Resumable': '1.0.0' };

@Controller({ path: '/clips' })
class ClipController {
  @ChunkedUpload({ chunkSizeBytes: CHUNK })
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

describe('a graceful stop while a chunk is written', () => {
  test('[file-t239] the drain of the uploads waits for a chunk still being written when the server closed, so its bytes are kept', async () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'development' })] });
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    const store = memoryChunkStore();
    const append = store.append.bind(store);
    // A slow store: the bytes of the chunk land 600 ms after it arrived, after the server closed.
    Object.defineProperty(store, 'append', {
      value: async (...args: Parameters<typeof append>) => {
        await testTool.settle(600);
        return append(...args);
      },
    });
    chunkStores.attach('main', store);
    ChunkedUploader.create().attach();
    await chunkedUploaders.start();
    httpServer.mount({ controllers: [ClipController] });
    const port = (await server.listen()).port;
    const created = await fetch(`http://127.0.0.1:${String(port)}/clips`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(3 * CHUNK) },
    });
    const path = new URL(created.headers.get('location') ?? '', 'http://x').pathname;
    const id = path.split('/').at(-1) ?? '';
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(
      `PATCH ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nTus-Resumable: 1.0.0\r\n` +
        `Content-Type: application/offset+octet-stream\r\nUpload-Offset: 0\r\n` +
        `Content-Length: ${String(CHUNK)}\r\n\r\n`,
    );
    socket.write(Buffer.alloc(CHUNK, 7));
    await testTool.settle(100);
    // The drain gives up on the request and cuts its connection; its write goes on.
    await httpServer.close({ timeoutMs: 300 });
    assert.equal((await store.find(id))?.offsetBytes, 0);
    await new ChunkedUploadHost().stop();
    socket.destroy();
    assert.equal((await store.find(id))?.offsetBytes, CHUNK);
  });

  test('[file-t247] the drain of the uploads waits for a chunk that starts within 100 ms after it began', async () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'development' })] });
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    const store = memoryChunkStore();
    const append = store.append.bind(store);
    // A slow store: the bytes land 300 ms after the chunk arrived, long after the drain began.
    Object.defineProperty(store, 'append', {
      value: async (...args: Parameters<typeof append>) => {
        await testTool.settle(300);
        return append(...args);
      },
    });
    chunkStores.attach('main', store);
    ChunkedUploader.create().attach();
    await chunkedUploaders.start();
    httpServer.mount({ controllers: [ClipController] });
    const port = (await server.listen()).port;
    const created = await fetch(`http://127.0.0.1:${String(port)}/clips`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(3 * CHUNK) },
    });
    const location = created.headers.get('location') ?? '';
    const id = location.split('/').at(-1) ?? '';
    // The drain begins with nothing written; a chunk comes 30 ms later.
    const stopping = new ChunkedUploadHost().stop();
    await testTool.settle(30);
    const sent = fetch(new URL(location, `http://127.0.0.1:${String(port)}`), {
      method: 'PATCH',
      headers: {
        ...tus,
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
      },
      body: Buffer.alloc(CHUNK, 7),
    });
    await stopping;
    assert.equal((await store.find(id))?.offsetBytes, CHUNK);
    assert.equal((await sent).status, 204);
  });

  test('[file-t240] the drain of the uploads ends at once when no chunk is written', async () => {
    const started = performance.now();
    await new ChunkedUploadHost().stop();
    assert.ok(performance.now() - started < 1000);
  });
});
