import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  metricFactory,
  Output,
  provider,
  type MetricBackend,
  type MetricLabels,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
  type ChunkedUploadCompleted,
  type ChunkedUploadCreated,
  type ChunkedUploadsExpired,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

const tus = { 'Tus-Resumable': '1.0.0' };
const BYTES = Buffer.from('hello, chunked events');

@Controller({ path: '/files' })
class FileController {
  @ChunkedUpload({ path: '/plain', chunkSizeBytes: 65_536, maxSizeBytes: 1_048_576, as: 'buffer' })
  @Output('unknown')
  plain(file: ChunkedFile): Promise<{ size: number }> {
    return Promise.resolve({ size: file.sizeBytes });
  }
}

/** What the counters of the metrics backend got, by metric name. */
const counted = new Map<string, { labels: MetricLabels; value: number }[]>();

/** A metrics backend that keeps what the counters got. */
const backend: MetricBackend = {
  createCounter: (spec) => ({
    inc: (labels, value = 1) => {
      counted.set(spec.name, [...(counted.get(spec.name) ?? []), { labels, value }]);
    },
  }),
  createHistogram: () => ({ observe: () => undefined }),
  createGauge: () => ({ inc: () => undefined, dec: () => undefined }),
};

beforeAll(() => {
  metricFactory.use(backend);
});

afterAll(() => {
  metricFactory.$testReset();
});

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
  counted.clear();
});

/** Starts a server with an uploader on a memory store; gives the uploader and the address. */
const start = async (): Promise<{ uploader: ChunkedUploader; base: string }> => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  const uploader = ChunkedUploader.create()
    .store(memoryChunkStore())
    .options({ sweepIntervalMs: 0, expiresInMs: 60_000 })
    .attach();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [FileController] });
  const address = await server.listen();
  return { uploader, base: `http://127.0.0.1:${String(address.port)}/files/plain` };
};

/** Opens an upload of `BYTES`; gives its address. */
const create = async (base: string): Promise<string> => {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      ...tus,
      'Upload-Length': String(BYTES.length),
      'Upload-Metadata': `filename ${Buffer.from('note.txt').toString('base64')}`,
    },
  });
  assert.equal(res.status, 201);
  return new URL(res.headers.get('location') ?? '', base).toString();
};

/** Sends `BYTES` as the one chunk of an upload. */
const patch = (url: string): Promise<Response> =>
  fetch(url, {
    method: 'PATCH',
    headers: { ...tus, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0' },
    body: BYTES,
  });

/** The sum of a counter under the uploader `main`. */
const sumOf = (name: string): number =>
  (counted.get(name) ?? [])
    .filter((i) => i.labels['uploader'] === 'main')
    .reduce((sum, i) => sum + i.value, 0);

describe('local events and metrics of a chunked uploader', () => {
  test('[file-t130] created and completed reach every listener after the state is stored; a failing listener fails nothing; a removed one hears nothing', async () => {
    const { uploader, base } = await start();
    const created: ChunkedUploadCreated[] = [];
    const completed: ChunkedUploadCompleted[] = [];
    const states: (string | undefined)[] = [];
    uploader.on('created', async (data) => {
      created.push(data);
      states.push((await uploader.store.find(data.id))?.state);
    });
    uploader.on('completed', async (data) => {
      completed.push(data);
      states.push((await uploader.store.find(data.id))?.state);
    });
    uploader.on('completed', () => {
      throw new Error('listener down');
    });
    const removed: unknown[] = [];
    const remove = uploader.on('created', (data) => {
      removed.push(data);
    });
    remove();

    const url = await create(base);
    const id = url.split('/').pop() ?? '';
    testMatch.like(created, [
      { uploader: 'main', id, lengthBytes: BYTES.length, metadata: { filename: 'note.txt' } },
    ]);
    assert.equal(completed.length, 0);

    const res = await patch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { size: BYTES.length });
    testMatch.like(completed, [
      {
        uploader: 'main',
        id,
        form: 'buffer',
        name: 'note.txt',
        sizeBytes: BYTES.length,
        route: created[0]?.route,
      },
    ]);
    assert.equal('bytes' in (completed[0] ?? {}), false);
    // Each listener saw the state its event stands for.
    assert.deepEqual(states, ['uploading', 'done']);
    assert.equal(removed.length, 0);
    // A replayed answer completes nothing again.
    assert.equal((await patch(url)).status, 200);
    assert.equal(completed.length, 1);

    assert.equal(sumOf('file_chunked_uploads_started_total'), 1);
    assert.equal(sumOf('file_chunked_uploads_completed_total'), 1);
  });

  test('[file-t131] a sweep sends one expired event with the ids it removed and none when it removed nothing, a call that finds its upload expired sends its id; a failing listener fails nothing', async () => {
    const { uploader, base } = await start();
    const expired: ChunkedUploadsExpired[] = [];
    uploader.on('expired', (data) => {
      expired.push(data);
    });
    uploader.on('expired', () => Promise.reject(new Error('listener down')));
    const ids = [await create(base), await create(base)].map((i) => i.split('/').pop() ?? '');

    assert.equal(await uploader.sweep(), 0);
    assert.equal(expired.length, 0);

    assert.equal(await uploader.sweep(Date.now() + 120_000), 2);
    assert.equal(expired.length, 1);
    testMatch.like(expired[0], { uploader: 'main' });
    testMatch.same([...(expired[0]?.ids ?? [])].sort(), [...ids].sort());
    assert.equal(await uploader.store.find(ids[0] ?? ''), undefined);

    assert.equal(await uploader.sweep(Date.now() + 120_000), 0);
    assert.equal(expired.length, 1);

    // A call that finds its upload expired removes it and sends the one id.
    const shortLived = await create(base);
    const shortId = shortLived.split('/').pop() ?? '';
    const record = await uploader.store.find(shortId);
    assert.ok(record !== undefined);
    await uploader.store.create({ ...record, id: `${shortId}x`, expiresAtMs: Date.now() - 1 });
    const head = await fetch(`${shortLived}x`, { method: 'HEAD', headers: tus });
    assert.equal(head.status, 404);
    assert.equal(expired.length, 2);
    testMatch.like(expired[1], { uploader: 'main', ids: [`${shortId}x`] });
    assert.equal(await uploader.store.find(`${shortId}x`), undefined);

    assert.equal(sumOf('file_chunked_uploads_started_total'), 3);
    assert.equal(sumOf('file_chunked_uploads_expired_total'), 3);
  });
});
