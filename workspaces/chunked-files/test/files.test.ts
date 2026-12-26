import { afterAll, afterEach, describe, onTestFinished, test, vi, type MockInstance } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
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
  createChunkDigest,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
  type ChunkedUploaderOptions,
  type ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { ChunkedFiles, type FilesChunkStore } from '@leyyo/file-chunked-files';
import { filesStoreOf } from './files-store.ts';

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
  const store = filesStoreOf({ folder: root });
  await store.open();
  return store;
};

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** The digest the flow keeps of a chunk (`lastDigest`, `digest` of a write). */
const chunkDigestOf = (bytes: Uint8Array): string =>
  createChunkDigest().update(bytes).digest('hex');

type WriteBytes = (
  this: FileHandle,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
type WritePieces = (
  this: FileHandle,
  pieces: readonly Uint8Array[],
) => Promise<{ bytesWritten: number; buffers: readonly Uint8Array[] }>;

/** The file handles of `node:fs/promises`, watched: every handle shares one prototype. */
const fileHandleSpies = async (
  root: string,
): Promise<{
  readonly realWrite: WriteBytes;
  readonly write: MockInstance<WriteBytes>;
  readonly writev: MockInstance<WritePieces>;
}> => {
  const probe = await open(join(root, 'probe'), 'w');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  await rm(join(root, 'probe'));
  return {
    // The real call, for a mock that lets some writes through; always called with its handle.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- kept to be called with `.call(handle)`
    realWrite: prototype.write,
    write: vi.spyOn(prototype, 'write') as unknown as MockInstance<WriteBytes>,
    writev: vi.spyOn(prototype, 'writev') as unknown as MockInstance<WritePieces>,
  };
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
  store: async () => filesStoreOf({ folder: await folder() }),
});

// The files go to temp files (no bucket).
chunkedUploadSuite('files store', { server, uploader: uploaderOn(false) });

// The finished files in a memory bucket, whose multipart uploads take native parts.
chunkedUploadSuite('files store, memory bucket', { server, uploader: uploaderOn(true) });

/** A file nobody wrote for an hour: its process is gone, whoever it was. */
const age = async (path: string): Promise<void> => {
  const then = new Date(Date.now() - 3_600_000);
  await utimes(path, then, then);
};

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
    await age(join(root, record.id, 'upload.json.x.tmp'));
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
    const open = (await readdir(join(root, record.id))).find((i) => i.endsWith('.open')) ?? '';
    assert.equal((await stat(join(root, record.id, open))).size, 30);
    // The record has not moved yet: the open chunk is not counted while it arrives.
    assert.equal((await store.find(record.id))?.offsetBytes, 0);
    // The restart: a new store on the folder as the kill left it keeps the 30 bytes.
    const left = await folder();
    await cp(root, left, { recursive: true });
    const restarted = await opened(left);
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
    await age(join(root, elsewhere.id, '50.open'));
    // A finished upload with an open chunk at its offset: no longer uploading.
    const finished = recordOf(100);
    await store.create(finished);
    await store.finish(finished.id, Date.now() + 60_000);
    await writeFile(join(root, finished.id, '0.open'), new Uint8Array(20).fill(4));
    await age(join(root, finished.id, '0.open'));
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
    assert.equal(first.digest, chunkDigestOf(new Uint8Array(5).fill(1)));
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

  test('[file-t272] read fills the buffer of the caller from the chunk files: across chunks, from an offset, short at the end, nothing of a later chunk once a part took the bytes', async () => {
    const store = await opened(await folder());
    const record = recordOf(30);
    await store.create(record);
    const expiresAtMs = Date.now() + 60_000;
    for (const [start, value] of [
      [0, 1],
      [10, 2],
      [20, 3],
    ] as const) {
      await store.append(record.id, {
        startBytes: start,
        bytes: new Uint8Array(10).fill(value),
        digest: `d${String(start)}`,
        expiresAtMs,
      });
    }
    const read = async (fromBytes: number, size: number): Promise<number[]> => {
      // A buffer with other bytes in it: only what was read counts.
      const into = new Uint8Array(size).fill(9);
      const filled = await store.read(record.id, fromBytes, into);
      return [...into.subarray(0, filled)];
    };
    assert.deepEqual(await read(0, 30), [...(await readAll(store, record.id))]);
    assert.deepEqual(await read(7, 8), [1, 1, 1, 2, 2, 2, 2, 2]);
    assert.deepEqual(await read(10, 10), Array<number>(10).fill(2));
    // Past the end: what is there, then short.
    assert.deepEqual(await read(25, 10), [3, 3, 3, 3, 3]);
    assert.deepEqual(await read(30, 4), []);
    assert.deepEqual(await read(0, 0), []);
    // A kept part drops the chunks it covers: a read of its bytes gives none of the next chunk.
    await store.keepPart(record.id, { partNumber: 1, etag: 'e', sizeBytes: 10, endBytes: 10 });
    assert.deepEqual(await read(0, 20), []);
    assert.deepEqual(await read(10, 20), [
      ...Array<number>(10).fill(2),
      ...Array<number>(10).fill(3),
    ]);
    assert.equal(await store.read('missing', 0, new Uint8Array(4)), 0);
  });

  test('[file-t273] only the bytes under a part are read back from the store, straight into the part (read), never through chunks; the object is the bytes sent', async () => {
    const uploader = await uploaderOn(true)('main', {});
    const kept: string[] = [];
    @Controller({ path: '/direct' })
    class DirectController {
      @ChunkedUpload({
        path: '/files',
        uploader: 'main',
        chunkSizeBytes: 8 * MIB,
        maxSizeBytes: 16 * MIB,
      })
      @Output('unknown')
      upload(file: ChunkedFile): Promise<unknown> {
        kept.push(file.key ?? '');
        return Promise.resolve({});
      }
    }
    const http = NodeHttpProvider.create()
      .http({ port: 0, host: '127.0.0.1', bodyLimitBytes: 8 * MIB })
      .attach();
    httpServer.mount({ controllers: [DirectController] });
    await chunkedUploaders.start();
    const { port } = await http.listen();
    onTestFinished(async () => {
      await httpServer.close();
      httpServer.$testReset();
      provider.$testClear('http-server');
      await chunkedUploaders.stop();
    });
    const read = vi.spyOn(uploader.store as FilesChunkStore, 'read');
    const chunks = vi.spyOn(uploader.store, 'chunks');
    const base = `http://127.0.0.1:${String(port)}`;
    const tus = { 'Tus-Resumable': '1.0.0' };
    // 12 MiB in chunks of 8 and 4: parts of 5, 5 and 2 MiB, the second across both chunks.
    const sent = randomBytes(12 * MIB);
    const created = await fetch(`${base}/direct/files`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(sent.length) },
    });
    assert.equal(created.status, 201);
    const address = new URL(created.headers.get('location') ?? '', base).href;
    for (const [start, end] of [
      [0, 8 * MIB],
      [8 * MIB, 12 * MIB],
    ] as const) {
      const patched = await fetch(address, {
        method: 'PATCH',
        headers: {
          ...tus,
          'Upload-Offset': String(start),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: sent.subarray(start, end),
      });
      assert.equal(patched.status < 300, true, String(patched.status));
    }
    assert.equal(kept.length, 1);
    const object = await uploader.target.get(kept[0] ?? '');
    const stored = Buffer.from(await new Response(object.body).arrayBuffer());
    assert.equal(stored.length, sent.length);
    assert.equal(sha256(stored), sha256(sent));
    assert.deepEqual(
      read.mock.calls.map((c) => [c[1], c[2].length]),
      // The parts 1 and 3 and the end of 2 went to the bucket as they came (file-t285).
      [[5 * MIB, 3 * MIB]],
    );
    assert.equal(chunks.mock.calls.length, 0);
  });

  test('[file-t274] a streamed chunk of many small pieces is written whole and in order; the pieces that arrive while a write runs go out together', async () => {
    const root = await folder();
    const store = await opened(root);
    const sent = randomBytes(3 * MIB + 123);
    const record = recordOf(sent.length - 23);
    await store.create(record);
    const handles = await fileHandleSpies(root);
    // Pieces of 1 to 4096 bytes, with an empty one among them.
    const pieces: Uint8Array[] = [];
    for (let index = 0, at = 0; at < sent.length; index++) {
      const size = index === 5 ? 0 : 1 + ((index * 7919) % 4096);
      pieces.push(sent.subarray(at, at + size));
      at += size;
    }
    const written = await store.appendStream(record.id, {
      startBytes: 0,
      bytes: Readable.from(pieces),
      expiresAtMs: Date.now() + 60_000,
    });
    // The declared length ends inside a batch: the bytes past it are not written.
    const expected = sent.subarray(0, record.lengthBytes);
    assert.equal(written?.sizeBytes, expected.length);
    assert.equal(written.isPastLength, true);
    assert.equal(written.failure, undefined);
    assert.equal(written.digest, chunkDigestOf(expected));
    assert.equal(sha256(await readAll(store, record.id)), sha256(expected));
    assert.equal((await store.find(record.id))?.offsetBytes, expected.length);
    // About 1,500 pieces: batches, far fewer calls of the file system than pieces.
    const calls = handles.write.mock.calls.length + handles.writev.mock.calls.length;
    assert.equal(handles.writev.mock.calls.length > 0, true);
    assert.equal(calls < 400, true, String(calls));
  });

  test('[file-t275] a write that fails ends the streamed chunk: the bytes written before it are kept and counted, the digest is theirs, the source is read no further', async () => {
    const root = await folder();
    const store = await opened(root);
    const record = recordOf(40 * 1000);
    await store.create(record);
    const handles = await fileHandleSpies(root);
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    // The first write takes its bytes, the second fails.
    handles.write.mockImplementationOnce(handles.realWrite);
    handles.write.mockRejectedValueOnce(full);
    handles.writev.mockRejectedValueOnce(full);
    let yielded = 0;
    async function* body(): AsyncGenerator<Uint8Array> {
      for (let index = 0; index < 40; index++) {
        yielded++;
        yield new Uint8Array(1000).fill(index + 1);
        // A turn of the event loop: the write before is over when the next piece comes.
        await testTool.settle(2);
      }
    }
    const written = await store.appendStream(record.id, {
      startBytes: 0,
      bytes: body(),
      expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(written?.failure, full);
    assert.equal(written.sizeBytes, 1000);
    assert.equal(written.digest, chunkDigestOf(new Uint8Array(1000).fill(1)));
    assert.equal(yielded < 10, true, String(yielded));
    assert.equal((await store.find(record.id))?.offsetBytes, 1000);
    assert.deepEqual([...(await readAll(store, record.id))], Array<number>(1000).fill(1));
  });

  test('[file-t276] a short write of the file system is finished piece by piece: nothing is lost or written twice', async () => {
    const root = await folder();
    const store = await opened(root);
    const sent = randomBytes(2 * MIB);
    const record = recordOf(sent.length);
    await store.create(record);
    const handles = await fileHandleSpies(root);
    // Every batch is taken short: its first piece and half of the second.
    handles.writev.mockImplementation(async function short(
      this: FileHandle,
      pieces: readonly Uint8Array[],
    ) {
      const [first, second] = pieces;
      const head = first ?? new Uint8Array(0);
      const half = (second ?? new Uint8Array(0)).subarray(0, Math.ceil((second?.length ?? 0) / 2));
      await handles.realWrite.call(this, head, 0, head.length);
      await handles.realWrite.call(this, half, 0, half.length);
      return { bytesWritten: head.length + half.length, buffers: [...pieces] };
    });
    const pieces: Uint8Array[] = [];
    for (let at = 0; at < sent.length; at += 3000) {
      pieces.push(sent.subarray(at, at + 3000));
    }
    const written = await store.appendStream(record.id, {
      startBytes: 0,
      bytes: Readable.from(pieces),
      expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(written?.sizeBytes, sent.length);
    assert.equal(written.failure, undefined);
    assert.equal(written.digest, chunkDigestOf(sent));
    assert.equal(handles.writev.mock.calls.length > 0, true);
    assert.equal(sha256(await readAll(store, record.id)), sha256(sent));
  });

  test('[file-t308] a record or a chunk that cannot be read is an error, never "no such upload" or fewer bytes', async () => {
    const root = await folder();
    const store = await opened(root);
    const record = recordOf(20);
    await store.create(record);
    for (const startBytes of [0, 10]) {
      const bytes = randomBytes(10);
      const expiresAtMs = Date.now() + 60_000;
      await store.append(record.id, { startBytes, bytes, digest: sha256(bytes), expiresAtMs });
    }
    const dir = join(root, record.id);
    const failsWith = async (code: string, work: () => Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(work());
      assert.equal((e as NodeJS.ErrnoException).code, code, String(e));
    };
    // A link to itself: `stat` fails with ELOOP, as it would with EIO or EMFILE.
    await rename(join(dir, '0.chunk'), join(root, 'kept.chunk'));
    await symlink('0.chunk', join(dir, '0.chunk'));
    await failsWith('ELOOP', () => readAll(store, record.id));
    await failsWith('ELOOP', () => store.read(record.id, 0, new Uint8Array(20)));
    await rename(join(root, 'kept.chunk'), join(dir, '0.chunk'));
    assert.equal((await readAll(store, record.id)).length, 20);
    // A folder in place of the record: reading it fails with EISDIR.
    await rename(join(dir, 'upload.json'), join(root, 'kept.json'));
    await mkdir(join(dir, 'upload.json'));
    await failsWith('EISDIR', () => store.find(record.id));
    await failsWith('EISDIR', () => store.countActive('u-1', Date.now()));
    // The sweep and the next start leave it as it is and go on with the others.
    const old = { ...recordOf(5), expiresAtMs: Date.now() - 1000 };
    await store.create(old);
    assert.deepEqual(await store.expired(Date.now(), 10), [old.id]);
    await opened(root);
    await rm(join(dir, 'upload.json'), { recursive: true });
    await rename(join(root, 'kept.json'), join(dir, 'upload.json'));
    assert.equal((await store.find(record.id))?.offsetBytes, 20);
    assert.equal((await readAll(store, record.id)).length, 20);
    assert.equal(await store.find('no-such-upload'), undefined);
  });

  test('[file-t310] a chunk that cannot be read at the completion fails that call only: the upload stays and completes later', async () => {
    await uploaderOn(false)('unread', {});
    const root = roots.at(-1) ?? '';
    const sizes: number[] = [];
    @Controller({ path: '/unread' })
    class UnreadController {
      @ChunkedUpload({ path: '/f', uploader: 'unread', chunkSizeBytes: 1024, maxSizeBytes: 4096 })
      @Output('unknown')
      upload(file: ChunkedFile): Promise<unknown> {
        sizes.push(file.sizeBytes);
        return Promise.resolve({});
      }
    }
    const http = server();
    httpServer.mount({ controllers: [UnreadController] });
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
    const created = await fetch(`${base}/unread/f`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': '2000' },
    });
    const url = new URL(created.headers.get('location') ?? '', base).href;
    const patch = async (offset: number): Promise<number> => {
      const answer = await fetch(url, {
        method: 'PATCH',
        headers: {
          ...tus,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': String(offset),
        },
        body: new Uint8Array(1000).fill(7),
      });
      return answer.status;
    };
    const head = (): Promise<Response> => fetch(url, { method: 'HEAD', headers: tus });
    assert.equal(await patch(0), 204);
    const dir = join(root, url.split('/').at(-1) ?? '');
    // The record cannot be read: a failure of the server, not an unknown upload.
    await rename(join(dir, 'upload.json'), join(root, 'kept.json'));
    await mkdir(join(dir, 'upload.json'));
    assert.equal((await head()).status, 500);
    await rm(join(dir, 'upload.json'), { recursive: true });
    await rename(join(root, 'kept.json'), join(dir, 'upload.json'));
    assert.equal((await head()).status, 200);
    await rename(join(dir, '0.chunk'), join(root, 'kept.chunk'));
    await symlink('0.chunk', join(dir, '0.chunk'));
    assert.equal(await patch(1000), 500);
    await rename(join(root, 'kept.chunk'), join(dir, '0.chunk'));
    // Every byte arrived: the next call completes it.
    assert.equal((await head()).status, 200);
    assert.deepEqual(sizes, [2000]);
  });

  test('[file-t326] a store that opens leaves the files another process still writes alone; the upload goes on and is whole', async () => {
    const root = await folder();
    const store = await opened(root);
    const record = recordOf(100);
    await store.create(record);
    const sent = randomBytes(100);
    const reached = Promise.withResolvers<undefined>();
    const goOn = Promise.withResolvers<undefined>();
    async function* body(): AsyncIterable<Uint8Array> {
      yield sent.subarray(0, 30);
      reached.resolve(undefined);
      await goOn.promise;
      yield sent.subarray(30, 70);
    }
    const expiresAtMs = Date.now() + 120_000;
    const writing = store.appendStream(record.id, { startBytes: 0, bytes: body(), expiresAtMs });
    await reached.promise;
    await testTool.settle(50);
    // A pod on another host writes a record at this moment.
    const theirs = `upload.json.4711-0123456789ab.${'0'.repeat(8)}.tmp`;
    await writeFile(join(root, record.id, theirs), '{');
    const other = await opened(root);
    assert.equal((await other.find(record.id))?.offsetBytes, 0);
    goOn.resolve(undefined);
    assert.equal((await writing)?.sizeBytes, 70);
    const rest = { startBytes: 70, bytes: sent.subarray(70), digest: 'd', expiresAtMs };
    assert.equal(await other.append(record.id, rest), true);
    assert.equal(sha256(await readAll(other, record.id)), sha256(sent));
    assert.ok((await readdir(join(root, record.id))).includes(theirs));
    // Its process is gone for good: the next start drops it.
    await age(join(root, record.id, theirs));
    await opened(root);
    assert.ok(!(await readdir(join(root, record.id))).includes(theirs));
  });

  test('[file-t327] a chunk file that reaches into the next one gives each byte once; a missing one ends the read', async () => {
    const root = await folder();
    const store = await opened(root);
    const record = recordOf(100);
    await store.create(record);
    const sent = randomBytes(100);
    const expiresAtMs = Date.now() + 60_000;
    for (const [startBytes, end] of [
      [0, 30],
      [30, 60],
      [60, 100],
    ] as const) {
      const bytes = sent.subarray(startBytes, end);
      await store.append(record.id, { startBytes, bytes, digest: 'd', expiresAtMs });
    }
    await writeFile(join(root, record.id, '0.chunk'), sent.subarray(0, 70));
    assert.equal(sha256(await readAll(store, record.id)), sha256(sent));
    await writeFile(join(root, record.id, '0.chunk'), sent.subarray(0, 30));
    await rm(join(root, record.id, '30.chunk'));
    assert.equal((await readAll(store, record.id)).length, 30);
  });

  test('[file-t328] a damaged record stops neither the count, the sweep nor the start: its folder is set aside', async () => {
    for (const text of ['', '{}', 'null', '{"record":{"id":"x"}}']) {
      const root = await folder();
      const store = await opened(root);
      const whole = { ...recordOf(5), expiresAtMs: Date.now() + 60_000 };
      const old = { ...recordOf(5), expiresAtMs: Date.now() - 1000 };
      const damaged = recordOf(5);
      for (const record of [whole, old, damaged]) {
        await store.create(record);
      }
      await writeFile(join(root, damaged.id, 'upload.json'), text);
      assert.equal(await store.countActive('u-1', Date.now()), 1, text);
      assert.deepEqual(await store.expired(Date.now(), 10), [old.id]);
      assert.equal(await store.find(damaged.id), undefined);
      assert.deepEqual(await readdir(join(root, `${damaged.id}.damaged`)), ['upload.json']);
      assert.equal(await (await opened(root)).countActive('u-1', Date.now()), 1);
    }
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
    const none = filesStoreOf({});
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

describe('a failed open', () => {
  test('[file-t342] a store whose folder could not be made opens once the volume is there', async () => {
    const mount = join(await folder(), 'mount');
    // The volume is not mounted: a file is where its folder should be.
    await writeFile(mount, '');
    const store = filesStoreOf({ folder: join(mount, 'uploads') });
    assert.equal(
      ((await testTool.rejectionOf(store.open())) as NodeJS.ErrnoException).code,
      'ENOTDIR',
    );
    await rm(mount);
    await store.open();
    const record = recordOf(3);
    await store.create(record);
    assert.equal((await store.find(record.id))?.id, record.id);
  });
});
