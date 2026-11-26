import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { config, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import * as tus from 'tus-js-client';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

const CHUNK = 65_536;

/** What the handler got, by upload id. */
const received = new Map<string, { readonly sha256: string; readonly name?: string }>();

@Controller({ path: '/media' })
class MediaController {
  @ChunkedUpload({ path: '/uploads', chunkSizeBytes: CHUNK, as: 'buffer', maxSizeBytes: 1_048_576 })
  @Output('unknown')
  uploaded(file: ChunkedFile): { readonly ok: true } {
    received.set(file.uploadId, {
      sha256: createHash('sha256')
        .update(file.bytes ?? new Uint8Array(0))
        .digest('hex'),
      ...(file.name === undefined ? {} : { name: file.name }),
    });
    return { ok: true };
  }
}

let endpoint = '';

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  ChunkedUploader.create().store(memoryChunkStore()).attach();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [MediaController] });
  const address = await server.listen();
  endpoint = `http://127.0.0.1:${String(address.port)}/media/uploads`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
});

/** Starts an upload of tus-js-client and waits for it. */
const send = (options: tus.UploadOptions, bytes: Buffer): Promise<tus.Upload> =>
  new Promise((resolve, reject) => {
    const upload = new tus.Upload(bytes, {
      ...options,
      onSuccess: () => {
        resolve(upload);
      },
      onError: reject,
    });
    upload.start();
  });

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describe('tus-js-client', () => {
  test('[file-t20] uploads a file in chunks to a route of @ChunkedUpload', async () => {
    const bytes = randomBytes(CHUNK * 3 + 99);
    const upload = await send(
      { endpoint, chunkSize: CHUNK, metadata: { filename: 'velo-frame.bin' }, retryDelays: [] },
      bytes,
    );
    const id = (upload.url ?? '').split('/').at(-1) ?? '';
    assert.deepEqual(received.get(id), { sha256: sha(bytes), name: 'velo-frame.bin' });
  });

  test('[file-t21] resumes a cut upload from its address', async () => {
    const bytes = randomBytes(CHUNK * 3);
    const url = await new Promise<string>((resolve, reject) => {
      const upload = new tus.Upload(bytes, {
        endpoint,
        chunkSize: CHUNK,
        retryDelays: [],
        onChunkComplete: () => {
          void upload.abort().then(() => {
            resolve(upload.url ?? '');
          });
        },
        onError: reject,
      });
      upload.start();
    });
    const id = url.split('/').at(-1) ?? '';
    assert.equal(received.has(id), false);
    let resumedFrom = -1;
    await send(
      {
        uploadUrl: url,
        chunkSize: CHUNK,
        retryDelays: [],
        onProgress: (sent) => {
          if (resumedFrom < 0) {
            resumedFrom = sent;
          }
        },
      },
      bytes,
    );
    assert.ok(resumedFrom >= CHUNK, `resumed from ${String(resumedFrom)}`);
    assert.equal(received.get(id)?.sha256, sha(bytes));
  });
});
