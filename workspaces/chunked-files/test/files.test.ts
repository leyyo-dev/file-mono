import { afterAll, afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { Readable } from 'node:stream';
import { config, DeveloperError, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import {
  ChunkedUpload,
  chunkStores,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedUploaderOptions,
  type ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
// Relative: the package resolves by its name once the lock file has it (npm install).
import { ChunkedFiles } from '../src/chunked-files.ts';
import { filesChunkStore } from '../src/files-chunk-store.ts';
import type { FilesChunkStore } from '../src/types.ts';

const roots: string[] = [];

/** A new empty folder. */
const folder = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'leyyo-chunked-files-'));
  roots.push(root);
  return root;
};

afterAll(async () => {
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
  for (const root of roots) {
    await rm(root, { recursive: true, force: true });
  }
});

/** The key of a developer error, or `undefined`. */
const keyOf = (error: unknown): string | undefined =>
  error instanceof DeveloperError ? error.code : undefined;

let count = 0;

/** A new upload record of `lengthBytes`, uploading. */
const recordOf = (lengthBytes: number): ChunkedUploadRecord => {
  count++;
  const now = Date.now();
  return {
    id: `files-${String(now)}-${String(count)}`,
    uploader: 'main',
    route: 'Files.upload',
    callerKey: 'u-1',
    lengthBytes,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: now,
    expiresAtMs: now + 60_000,
  };
};

/** Every byte of the chunks of an upload. */
const readAll = async (store: FilesChunkStore, id: string): Promise<Buffer> => {
  const all: Uint8Array[] = [];
  for await (const chunk of store.chunks(id)) {
    all.push(chunk);
  }
  return Buffer.concat(all);
};

/** An opened store on `root`. */
const opened = async (root: string): Promise<FilesChunkStore> => {
  const store = filesChunkStore('main', { folder: root });
  await store.open();
  return store;
};

const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

const MIB = 1024 * 1024;

/** An uploader on a files store of a new folder; `main` takes a bucket when asked. */
const uploaderOn =
  (hasBucket: boolean) =>
  async (name: string, options: ChunkedUploaderOptions): Promise<ChunkedUploader> => {
    ChunkedFiles.create(name)
      .configure({ folder: await folder() })
      .attach();
    const setup = ChunkedUploader.create(name).store(name).options(options);
    if (name === 'main' && hasBucket) {
      count++;
      const bucket = BucketMemory.create(`chunked-files-${String(count)}`)
        .configure({})
        .attach();
      await bucket.connect();
      setup.target(bucket);
    }
    return setup.attach();
  };

chunkStoreSuite('files store', {
  store: async () => filesChunkStore('main', { folder: await folder() }),
});

// The files go to temp files (no bucket).
chunkedUploadSuite('files store', { server, uploader: uploaderOn(false) });

// The finished files in a memory bucket, whose multipart uploads take native parts.
chunkedUploadSuite('files store, memory bucket', { server, uploader: uploaderOn(true) });

describe('the chunk store on the file system', () => {
  afterEach(() => {
    config.$testReset();
    chunkedUploaders.$testReset();
  });

  test('[file-t241] keeps the uploads across a restart: a new store on the folder finds the record and the chunks', async () => {
    const root = await folder();
    const first = await opened(root);
    const record = recordOf(10);
    await first.create(record);
    const expiresAtMs = Date.now() + 120_000;
    for (const [start, value] of [
      [0, 1],
      [4, 2],
    ] as const) {
      const isAppended = await first.append(record.id, {
        startBytes: start,
        bytes: new Uint8Array(4).fill(value),
        digest: `d${String(start)}`,
        expiresAtMs,
      });
      assert.equal(isAppended, true);
    }
    // A write that a crash cut before its rename leaves a temporary file; the restart drops it.
    await writeFile(join(root, record.id, 'upload.json.x.tmp'), '{');
    const again = await opened(root);
    const found = await again.find(record.id);
    assert.equal(found?.offsetBytes, 8);
    assert.equal(found.expiresAtMs, expiresAtMs);
    assert.equal(found.lastDigest, 'd4');
    assert.deepEqual([...(await readAll(again, record.id))], [1, 1, 1, 1, 2, 2, 2, 2]);
    assert.deepEqual((await readdir(join(root, record.id))).sort(), [
      '0.chunk',
      '4.chunk',
      'upload.json',
    ]);
    assert.equal(again.folder, root);
  });

  test('[file-t242] writes an open chunk as it arrives, so after a kill the next start answers the byte the client stood at', async () => {
    const root = await folder();
    const store = await opened(root);
    const record = recordOf(100);
    await store.create(record);
    const reached = Promise.withResolvers<undefined>();
    const never = Promise.withResolvers<undefined>();
    // 30 bytes arrive, then the client stalls: the process is killed before the chunk ends.
    async function* body(): AsyncIterable<Uint8Array> {
      yield new Uint8Array(10).fill(5);
      yield new Uint8Array(20).fill(6);
      reached.resolve(undefined);
      await never.promise;
    }
    const expiresAtMs = Date.now() + 120_000;
    void store.appendStream(record.id, { startBytes: 0, bytes: body(), expiresAtMs });
    await reached.promise;
    await testTool.settle(50);
    assert.equal((await stat(join(root, record.id, '0.open'))).size, 30);
    // The record has not moved yet: the open chunk is not counted while it arrives.
    assert.equal((await store.find(record.id))?.offsetBytes, 0);
    // The restart: a new store on the folder keeps the 30 bytes.
    const restarted = await opened(root);
    const found = await restarted.find(record.id);
    assert.equal(found?.offsetBytes, 30);
    assert.equal(found.expiresAtMs, expiresAtMs);
    assert.equal(found.lastDigest, undefined);
    const bytes = await readAll(restarted, record.id);
    assert.deepEqual([...bytes], [...Array<number>(10).fill(5), ...Array<number>(20).fill(6)]);
    never.resolve(undefined);
  });

  test('[file-t248] the next start drops an open chunk of an upload that is not uploading at its offset', async () => {
    const root = await folder();
    const store = await opened(root);
    // An upload at 0 with an open chunk at 50: not its offset.
    const elsewhere = recordOf(100);
    await store.create(elsewhere);
    await writeFile(join(root, elsewhere.id, '50.open'), new Uint8Array(20).fill(3));
    // A finished upload with an open chunk at its offset: no longer uploading.
    const finished = recordOf(100);
    await store.create(finished);
    await store.finish(finished.id, Date.now() + 60_000);
    await writeFile(join(root, finished.id, '0.open'), new Uint8Array(20).fill(4));
    const restarted = await opened(root);
    assert.equal((await restarted.find(elsewhere.id))?.offsetBytes, 0);
    assert.equal((await restarted.find(finished.id))?.offsetBytes, 0);
    assert.deepEqual(
      (await readdir(join(root, elsewhere.id))).filter((i) => i.endsWith('.open')),
      [],
    );
    assert.deepEqual(
      (await readdir(join(root, finished.id))).filter((i) => i.endsWith('.open')),
      [],
    );
  });

  test('[file-t243] a streamed chunk keeps the bytes before a cut, stops at the declared length and refuses another offset', async () => {
    const store = await opened(await folder());
    const record = recordOf(12);
    await store.create(record);
    const cut = new Error('client gone');
    async function* cutBody(): AsyncIterable<Uint8Array> {
      yield new Uint8Array(5).fill(1);
      await Promise.resolve();
      throw cut;
    }
    const expiresAtMs = Date.now() + 60_000;
    const first = await store.appendStream(record.id, {
      startBytes: 0,
      bytes: cutBody(),
      expiresAtMs,
    });
    assert.equal(first?.sizeBytes, 5);
    assert.equal(first.failure, cut);
    assert.equal(first.isPastLength, false);
    assert.equal(
      first.digest,
      createHash('sha256').update(new Uint8Array(5).fill(1)).digest('hex'),
    );
    const moved = await store.find(record.id);
    assert.equal(moved?.offsetBytes, 5);
    assert.equal(moved.lastDigest, first.digest);
    const wrong = await store.appendStream(record.id, {
      startBytes: 0,
      bytes: Readable.from([new Uint8Array(1)]),
      expiresAtMs,
    });
    assert.equal(wrong, undefined);
    const past = await store.appendStream(record.id, {
      startBytes: 5,
      bytes: Readable.from([new Uint8Array(10).fill(2)]),
      expiresAtMs,
    });
    assert.equal(past?.sizeBytes, 7);
    assert.equal(past.isPastLength, true);
    assert.equal((await store.find(record.id))?.offsetBytes, 12);
    assert.deepEqual([...(await readAll(store, record.id))], [1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2]);
  });

  test('[file-t249] a chunk cut mid-body on the network keeps the bytes that arrived; HEAD answers them', async () => {
    await uploaderOn(false)('cut', {});
    @Controller({ path: '/cut' })
    class CutController {
      @ChunkedUpload({ path: '/files', uploader: 'cut', chunkSizeBytes: 1024, maxSizeBytes: 4096 })
      @Output('unknown')
      upload(): Promise<unknown> {
        return Promise.resolve({});
      }
    }
    const http = server();
    httpServer.mount({ controllers: [CutController] });
    await chunkedUploaders.start();
    const { port } = await http.listen();
    onTestFinished(async () => {
      await httpServer.close();
      httpServer.$testReset();
      provider.$testClear('http-server');
      await chunkedUploaders.stop();
    });
    const base = `http://127.0.0.1:${String(port)}`;
    const tus = { 'Tus-Resumable': '1.0.0' };
    const created = await fetch(`${base}/cut/files`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': '2000' },
    });
    assert.equal(created.status, 201);
    const path = new URL(created.headers.get('location') ?? '', base).pathname;
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `PATCH ${path} HTTP/1.1\r\nHost: x\r\nTus-Resumable: 1.0.0\r\n` +
          'Content-Type: application/offset+octet-stream\r\nUpload-Offset: 0\r\n' +
          'Content-Length: 1000\r\n\r\n',
      );
      socket.write(new Uint8Array(300).fill(5), () => {
        // The client goes before the rest of its 1000 bytes.
        setTimeout(() => socket.destroy(), 50);
      });
    });
    socket.on('error', () => undefined);
    await vi.waitFor(async () => {
      const head = await fetch(`${base}${path}`, { method: 'HEAD', headers: tus });
      assert.equal(head.headers.get('upload-offset'), '300');
    });
    const rest = await fetch(`${base}${path}`, {
      method: 'PATCH',
      headers: {
        ...tus,
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '300',
      },
      body: new Uint8Array(700).fill(6),
    });
    assert.equal(rest.status, 204);
    assert.equal(rest.headers.get('upload-offset'), '1000');
  });

  test('[file-t251] the parts a chunk cut mid-body filled are cut at once, not with the next chunk', async () => {
    const uploader = await uploaderOn(true)('main', {});
    @Controller({ path: '/parts' })
    class PartsController {
      @ChunkedUpload({
        path: '/files',
        uploader: 'main',
        chunkSizeBytes: 8 * MIB,
        maxSizeBytes: 16 * MIB,
      })
      @Output('unknown')
      upload(): Promise<unknown> {
        return Promise.resolve({});
      }
    }
    const http = NodeHttpProvider.create()
      .http({ port: 0, host: '127.0.0.1', bodyLimitBytes: 8 * MIB })
      .attach();
    httpServer.mount({ controllers: [PartsController] });
    await chunkedUploaders.start();
    const { port } = await http.listen();
    onTestFinished(async () => {
      await httpServer.close();
      httpServer.$testReset();
      provider.$testClear('http-server');
      await chunkedUploaders.stop();
    });
    const base = `http://127.0.0.1:${String(port)}`;
    const tus = { 'Tus-Resumable': '1.0.0' };
    const created = await fetch(`${base}/parts/files`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(12 * MIB) },
    });
    assert.equal(created.status, 201);
    const path = new URL(created.headers.get('location') ?? '', base).pathname;
    const id = path.split('/').at(-1) ?? '';
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `PATCH ${path} HTTP/1.1\r\nHost: x\r\nTus-Resumable: 1.0.0\r\n` +
          'Content-Type: application/offset+octet-stream\r\nUpload-Offset: 0\r\n' +
          `Content-Length: ${String(8 * MIB)}\r\n\r\n`,
      );
      socket.write(new Uint8Array(6 * MIB).fill(7), () => {
        // The client goes before the rest of its chunk; 6 MiB fill the first 5 MiB part.
        setTimeout(() => socket.destroy(), 50);
      });
    });
    socket.on('error', () => undefined);
    await vi.waitFor(
      async () => {
        assert.deepEqual(
          (await uploader.store.parts(id)).map((i) => [i.partNumber, i.sizeBytes]),
          [[1, 5 * MIB]],
        );
      },
      { timeout: 5000 },
    );
  });

  test('[file-t244] the setup: configure once, attach only configured, the folder from FILE_CHUNKED_FILES_FOLDER per name, none refused at open', async () => {
    const twice = ChunkedFiles.create('twice').configure({});
    assert.equal(
      keyOf(testTool.errorOf(() => twice.configure({}))),
      'leyyo.file.chunked.files.configured',
    );
    assert.equal(
      keyOf(testTool.errorOf(() => ChunkedFiles.create('bare').attach())),
      'leyyo.file.chunked.files.not-configured',
    );
    const root = await folder();
    config.load({ sources: [testTool.source({ FILE_CHUNKED_FILES_FOLDER: root })] });
    const store = ChunkedFiles.create('videos').configure({}).attach();
    assert.equal(chunkStores.get('videos'), store);
    assert.equal(store.name, 'files:videos');
    await store.open();
    assert.equal(store.folder, join(root, 'videos'));
    assert.deepEqual(await readdir(root), ['videos']);
    config.$testReset();
    config.load({ sources: [testTool.source({})] });
    const none = filesChunkStore('none', {});
    assert.equal(
      keyOf(await testTool.rejectionOf(none.open())),
      'leyyo.file.chunked.files.no-folder',
    );
    assert.equal(
      keyOf(await testTool.rejectionOf(none.find('x'))),
      'leyyo.file.chunked.files.not-open',
    );
  });
});
