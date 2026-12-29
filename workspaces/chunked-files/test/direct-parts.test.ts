import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buckets, type BucketBase } from '@leyyo/bucket';
import { BucketFs } from '@leyyo/bucket-fs';
import { BucketMemory } from '@leyyo/bucket/testing';
import { config, Output, provider, ServiceUnavailableError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ChunkedUpload,
  chunkStores,
  createChunkDigest,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
  type ChunkStore,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { ChunkedFiles, type FilesChunkStore } from '@leyyo/file-chunked-files';

const MIB = 1024 * 1024;
/** A native part of the buckets here. */
const PART = 5 * MIB;
const TUS = { 'Tus-Resumable': '1.0.0' };
const CHUNK_TYPE = 'application/offset+octet-stream';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** The digest the flow keeps of a chunk (`lastDigest`, `digest` of a write). */
const chunkDigestOf = (bytes: Uint8Array): string =>
  createChunkDigest().update(bytes).digest('hex');

/** Where the chunks wait and the file ends: a store without `appendStream`, and one with it. */
interface Place {
  readonly label: string;
  readonly make: (
    root: string,
  ) => Promise<{ readonly store: ChunkStore; readonly bucket: BucketBase }>;
}

let count = 0;

const PLACES: readonly Place[] = [
  {
    label: 'memory store, memory bucket',
    make: async () => {
      const bucket = BucketMemory.create(`direct-${String(++count)}`)
        .configure({})
        .attach();
      await bucket.connect();
      const store = memoryChunkStore();
      chunkStores.attach('main', store);
      return { store, bucket };
    },
  },
  {
    label: 'files store, folder bucket',
    make: async (root) => {
      const name = `direct-${String(++count)}`;
      await mkdir(join(root, 'bucket'));
      const bucket = BucketFs.create(name)
        .configure({ name, root: join(root, 'bucket'), shouldCreate: true })
        .attach();
      await bucket.connect();
      ChunkedFiles.create()
        .configure({ folder: join(root, 'chunks') })
        .attach();
      return { store: chunkStores.get(), bucket };
    },
  },
];

/** A running server with one chunked route on a place, and a tus client of it. */
class Bench {
  /** The files the handler got. */
  readonly files: ChunkedFile[] = [];

  private constructor(
    readonly store: ChunkStore,
    readonly bucket: BucketBase,
    readonly uploader: ChunkedUploader,
    private readonly _port: () => number,
  ) {}

  static async start(place: Place, completionLeaseMs = 600_000): Promise<Bench> {
    const root = await mkdtemp(join(tmpdir(), 'leyyo-direct-parts-'));
    const { store, bucket } = await place.make(root);
    const uploader = ChunkedUploader.create()
      .target(bucket)
      .options({ completionLeaseMs })
      .attach();
    let port = 0;
    const bench = new Bench(store, bucket, uploader, () => port);
    @Controller({ path: '/videos' })
    class VideosController {
      @ChunkedUpload({ chunkSizeBytes: 16 * MIB, maxSizeBytes: 64 * MIB })
      @Output('unknown')
      uploaded(file: ChunkedFile): { readonly size: number } {
        bench.files.push(file);
        return { size: file.sizeBytes };
      }
    }
    const http = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    httpServer.mount({ controllers: [VideosController] });
    await chunkedUploaders.start();
    ({ port } = await http.listen());
    onTestFinished(async () => {
      await httpServer.close();
      httpServer.$testReset();
      provider.$testClear('http-server');
      await chunkedUploaders.stop();
      await bucket.close();
      buckets.$testReset();
      await rm(root, { recursive: true, force: true });
    });
    return bench;
  }

  /** Creates an upload; gives its id. */
  async create(sizeBytes: number, filetype?: string): Promise<string> {
    const answer = await fetch(this._url(''), {
      method: 'POST',
      headers: {
        ...TUS,
        'Upload-Length': String(sizeBytes),
        ...(filetype === undefined
          ? {}
          : { 'Upload-Metadata': `filetype ${Buffer.from(filetype).toString('base64')}` }),
      },
    });
    assert.equal(answer.status, 201);
    return (answer.headers.get('location') ?? '').split('/').at(-1) ?? '';
  }

  patch(id: string, offset: number, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
    return fetch(this._url(`/${id}`), {
      method: 'PATCH',
      headers: { ...TUS, 'Upload-Offset': String(offset), 'Content-Type': CHUNK_TYPE },
      body: bytes,
    });
  }

  /** The offset `HEAD` answers, or its status when that is not 200. */
  async head(id: string): Promise<number> {
    const answer = await fetch(this._url(`/${id}`), { method: 'HEAD', headers: TUS });
    return answer.status === 200 ? Number(answer.headers.get('upload-offset')) : -answer.status;
  }

  async remove(id: string): Promise<number> {
    return (await fetch(this._url(`/${id}`), { method: 'DELETE', headers: TUS })).status;
  }

  /** A `PATCH` that declares `sizeBytes`, its bytes written by hand. */
  open(id: string, offset: number, sizeBytes: number): ReturnType<typeof connect> {
    const socket = connect(this._port(), '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(
      `PATCH /videos/${id} HTTP/1.1\r\nHost: x\r\nTus-Resumable: 1.0.0\r\n` +
        `Content-Type: ${CHUNK_TYPE}\r\nUpload-Offset: ${String(offset)}\r\n` +
        `Content-Length: ${String(sizeBytes)}\r\n\r\n`,
    );
    return socket;
  }

  /** Sends the rest of a file from `offset` in chunks; the answer of the last one. */
  async send(
    id: string,
    file: Uint8Array<ArrayBuffer>,
    chunkBytes: number,
    offset = 0,
  ): Promise<Response> {
    let answer: Response | undefined;
    for (let start = offset; start < file.length; start += chunkBytes) {
      answer = await this.patch(id, start, file.subarray(start, start + chunkBytes));
      assert.ok(answer.status < 300, `${String(start)}: ${String(answer.status)}`);
    }
    assert.ok(answer);
    return answer;
  }

  /** The object of an upload is the file, byte by byte. */
  async assertObject(id: string, file: Uint8Array): Promise<void> {
    const bytes = await this.bucket.read(id);
    assert.equal(bytes.length, file.length);
    assert.equal(sha256(bytes), sha256(file));
  }

  /** How many bytes of an upload wait in the store behind its parts. */
  async waiting(id: string): Promise<number> {
    const from = (await this.store.parts(id)).at(-1)?.endBytes ?? 0;
    let size = 0;
    for await (const piece of this.store.chunks(id, from)) {
      size += piece.length;
    }
    return size;
  }

  private _url(path: string): string {
    return `http://127.0.0.1:${String(this._port())}/videos${path}`;
  }
}

describe.each(PLACES)('parts of a chunk straight to the bucket ($label)', (place) => {
  afterEach(() => {
    vi.restoreAllMocks();
    config.$testReset();
    chunkedUploaders.$testReset();
    chunkStores.$testReset();
  });

  test('[file-t285] a full part never passes the store: only what is left under a part does; the object is the file', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(24 * MIB);
    const id = await bench.create(file.length);
    const parts = vi.spyOn(bench.store, 'appendPart');
    const cut = vi.spyOn(bench.store, 'keepPart');
    assert.equal((await bench.patch(id, 0, file.subarray(0, 8 * MIB))).status, 204);
    assert.equal(await bench.head(id), 8 * MIB);
    assert.equal(await bench.waiting(id), 3 * MIB);
    testMatch.like(await bench.store.find(id), {
      lastStartBytes: 0,
      lastDigest: chunkDigestOf(file.subarray(0, 8 * MIB)),
    });
    assert.equal((await bench.send(id, file, 8 * MIB, 8 * MIB)).status, 200);
    assert.deepEqual(
      parts.mock.calls.map(([, w]) => [w.startBytes, w.part.endBytes]),
      [
        [0, PART],
        [8 * MIB, 10 * MIB],
        [10 * MIB, 15 * MIB],
        [16 * MIB, 20 * MIB],
        // The last, shorter part of the file.
        [20 * MIB, 24 * MIB],
      ],
    );
    // No part was cut from the store.
    assert.equal(cut.mock.calls.length, 0);
    await bench.assertObject(id, file);
  });

  test.each([1, 3, 7, 11])(
    '[file-t294] chunks of %i MiB, which divide badly into parts, give the file',
    async (size) => {
      const bench = await Bench.start(place);
      const file = randomBytes(23 * MIB + 17);
      const id = await bench.create(file.length);
      assert.equal((await bench.send(id, file, size * MIB)).status, 200);
      await bench.assertObject(id, file);
      assert.equal(bench.files.length, 1);
    },
  );

  test('[file-t286] a call that dies after the part is in the bucket and before it is recorded counts none of it: the chunk sent again writes the part again', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(12 * MIB);
    const id = await bench.create(file.length);
    const put = vi.spyOn(bench.bucket, 'putPart');
    vi.spyOn(bench.store, 'appendPart').mockRejectedValueOnce(
      new ServiceUnavailableError({ op: 'appendPart' }),
    );
    assert.equal((await bench.patch(id, 0, file.subarray(0, 8 * MIB))).status, 503);
    assert.equal(put.mock.calls.length, 1);
    assert.equal(await bench.head(id), 0);
    assert.deepEqual(await bench.store.parts(id), []);
    assert.equal((await bench.send(id, file, 8 * MIB)).status, 200);
    assert.deepEqual(
      put.mock.calls.map((c) => c[1]),
      [1, 1, 2, 3],
    );
    await bench.assertObject(id, file);
  });

  test('[file-t287] a part the bucket refuses goes to the store with the rest of the chunk, which is accepted; the next chunk writes the part', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(16 * MIB);
    const id = await bench.create(file.length);
    const put = vi
      .spyOn(bench.bucket, 'putPart')
      .mockRejectedValueOnce(new ServiceUnavailableError({ op: 'putPart' }));
    assert.equal((await bench.patch(id, 0, file.subarray(0, 8 * MIB))).status, 204);
    assert.equal(put.mock.calls.length, 1);
    assert.equal(await bench.waiting(id), 8 * MIB);
    testMatch.like(await bench.store.find(id), {
      offsetBytes: 8 * MIB,
      lastStartBytes: 0,
      lastDigest: chunkDigestOf(file.subarray(0, 8 * MIB)),
    });
    assert.equal((await bench.send(id, file, 4 * MIB, 8 * MIB)).status, 200);
    await bench.assertObject(id, file);
  });

  test('[file-t288] a client cut mid-chunk keeps every byte that arrived, the full parts in the bucket and the rest in the store', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(20 * MIB);
    const id = await bench.create(file.length);
    const arrived = 12 * MIB + 5;
    const appendPart = vi.spyOn(bench.store, 'appendPart');
    const socket = bench.open(id, 0, 16 * MIB);
    socket.write(file.subarray(0, arrived), () => {
      // Every byte was handed to the system; the end follows them.
      socket.end();
    });
    await testTool.until(() => appendPart.mock.calls.length === 2, { timeoutMs: 10_000 });
    await vi.waitFor(
      async () => {
        assert.equal(await bench.head(id), arrived);
      },
      { timeout: 10_000 },
    );
    assert.equal((await bench.store.parts(id)).length, 2);
    assert.equal(await bench.waiting(id), arrived - 2 * PART);
    // What is kept is remembered as the chunk that came: its digest is that of the bytes kept.
    testMatch.like(await bench.store.find(id), {
      lastStartBytes: 0,
      lastDigest: chunkDigestOf(file.subarray(0, arrived)),
    });
    assert.equal((await bench.send(id, file, 8 * MIB, arrived)).status, 200);
    await bench.assertObject(id, file);
  });

  test('[file-t289] a stale writer: the offset another pod moved is seen before the part is written, or by the store after it; the chunk is 409 and the winner stays', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(12 * MIB);
    const { store, bucket } = bench;
    /** Another pod takes the same bytes first. */
    const win = async (id: string): Promise<void> => {
      const bytes = file.subarray(0, 6 * MIB);
      const expiresAtMs = Date.now() + 600_000;
      assert.equal(
        await store.append(id, { startBytes: 0, bytes, digest: sha256(bytes), expiresAtMs }),
        true,
      );
    };
    const put = vi.spyOn(bucket, 'putPart');
    const real = bucket.putPart.bind(bucket);

    // Before the write: nothing goes to the bucket.
    const early = await bench.create(file.length);
    const parts = store.parts.bind(store);
    vi.spyOn(store, 'parts').mockImplementationOnce(async (id) => {
      const kept = await parts(id);
      await win(id);
      return kept;
    });
    assert.equal((await bench.patch(early, 0, file.subarray(0, 8 * MIB))).status, 409);
    assert.equal(put.mock.calls.length, 0);

    // While the part is written: the store refuses it.
    const late = await bench.create(file.length);
    put.mockImplementationOnce(async (...args) => {
      const part = await real(...args);
      await win(late);
      return part;
    });
    assert.equal((await bench.patch(late, 0, file.subarray(0, 8 * MIB))).status, 409);
    assert.deepEqual(await store.parts(late), []);
    for (const id of [early, late]) {
      assert.equal(await bench.head(id), 6 * MIB);
      assert.equal((await bench.send(id, file, 8 * MIB, 6 * MIB)).status, 200);
      await bench.assertObject(id, file);
    }
  });

  test('[file-t290] a chunk sent again after its answer was lost is answered again, its parts not written twice', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(15 * MIB);
    const id = await bench.create(file.length);
    const put = vi.spyOn(bench.bucket, 'putPart');
    // Ends at a part, then ends the file.
    for (const [start, end, status] of [
      [0, 10 * MIB, 204],
      [10 * MIB, 15 * MIB, 200],
    ] as const) {
      const chunk = file.subarray(start, end);
      assert.equal((await bench.patch(id, start, chunk)).status, status);
      const writes = put.mock.calls.length;
      const again = await bench.patch(id, start, chunk);
      assert.equal(again.status, status);
      assert.equal(again.headers.get('upload-offset'), String(end));
      assert.equal(put.mock.calls.length, writes);
      // Other bytes at that offset are no repeat.
      const other = randomBytes(chunk.length);
      assert.equal((await bench.patch(id, start, other)).status, 409);
    }
    assert.equal(bench.files.length, 1);
    await bench.assertObject(id, file);
  });

  test('[file-t291] an upload removed or swept while its part is being written is gone: the chunk is 404 and the multipart upload is given up after the part landed', async () => {
    const bench = await Bench.start(place);
    const { bucket, store } = bench;
    const file = randomBytes(12 * MIB);
    const real = bucket.putPart.bind(bucket);
    const put = vi.spyOn(bucket, 'putPart');
    const abort = vi.spyOn(bucket, 'abortMultipart');
    for (const remove of [
      async (id: string): Promise<void> => {
        assert.equal(await bench.remove(id), 204);
      },
      async (): Promise<void> => {
        assert.equal(await bench.uploader.sweep(Date.now() + 365 * 24 * 3_600_000), 1);
      },
    ]) {
      const id = await bench.create(file.length);
      const multipart = (await store.find(id))?.multipart;
      assert.ok(multipart);
      abort.mockClear();
      const order: string[] = [];
      put.mockImplementationOnce(async (...args) => {
        const part = await real(...args);
        await remove(id);
        assert.equal(abort.mock.calls.length, 1);
        order.push('landed');
        return part;
      });
      assert.equal((await bench.patch(id, 0, file.subarray(0, 8 * MIB))).status, 404);
      assert.deepEqual(order, ['landed']);
      assert.equal(abort.mock.calls.length, 2);
      assert.equal(await bench.head(id), -404);
      const upload = { key: multipart.key, uploadId: multipart.uploadId };
      await assert.rejects(real(upload, 1, new Uint8Array(1)), {
        name: 'BucketObjectNotFoundError',
      });
    }
  });

  test('[file-t292] a part write that hangs is left at its stall and its bytes go to the store; the late write never lands over the part written after it', async () => {
    const bench = await Bench.start(place, 400);
    const file = randomBytes(12 * MIB);
    const id = await bench.create(file.length);
    const real = bench.bucket.putPart.bind(bench.bucket);
    const release = Promise.withResolvers<undefined>();
    const order: string[] = [];
    let writes = 0;
    vi.spyOn(bench.bucket, 'putPart').mockImplementation(async (...args) => {
      const isFirst = ++writes === 1;
      if (isFirst) {
        await release.promise;
      }
      const part = await real(...args);
      order.push(isFirst ? 'late' : `part ${String(args[1])}`);
      return part;
    });
    assert.equal((await bench.patch(id, 0, file.subarray(0, 8 * MIB))).status, 204);
    assert.equal(await bench.waiting(id), 8 * MIB);
    release.resolve(undefined);
    assert.equal((await bench.patch(id, 8 * MIB, file.subarray(8 * MIB))).status, 200);
    // The signal of the write cut the late one: it never reached the bucket.
    assert.deepEqual(order, ['part 1', 'part 2', 'part 3']);
    await bench.assertObject(id, file);
  });

  test('[file-t295] the content is checked as before: HTML declared as PNG is refused at the end (422), its upload and object gone', async () => {
    const bench = await Bench.start(place);
    const file = Buffer.concat([
      Buffer.from('<!DOCTYPE html><html><body>x</body></html>'),
      Buffer.alloc(8 * MIB, 0x20),
    ]);
    const id = await bench.create(file.length, 'image/png');
    assert.equal((await bench.patch(id, 0, file)).status, 422);
    assert.equal(await bench.head(id), -404);
    assert.equal(await bench.bucket.exists(id), false);
    assert.equal(bench.files.length, 0);
  });

  test('[file-t293] a client slower than a part goes to a store that writes bytes as they arrive; a store that takes chunks whole lets the part gather', async () => {
    const bench = await Bench.start(place);
    const file = randomBytes(12 * MIB);
    const id = await bench.create(file.length);
    const { store } = bench;
    const appendStream =
      store.appendStream === undefined
        ? undefined
        : vi.spyOn(store as Required<ChunkStore>, 'appendStream');
    const appendPart = vi.spyOn(store, 'appendPart');
    const socket = bench.open(id, 0, 8 * MIB);
    socket.write(file.subarray(0, 2 * MIB));
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // The two megabytes are in the hands of the store while the client still sends.
    assert.equal(appendStream?.mock.calls.length ?? 0, appendStream === undefined ? 0 : 1);
    socket.write(file.subarray(2 * MIB, 8 * MIB));
    await vi.waitFor(
      async () => {
        assert.equal((await store.find(id))?.offsetBytes, 8 * MIB);
        assert.equal((await store.parts(id)).length, 1);
      },
      { timeout: 10_000 },
    );
    // Cut from the store after the chunk, or written as it gathered.
    assert.equal(appendPart.mock.calls.length, appendStream === undefined ? 1 : 0);
    testMatch.like(await store.find(id), {
      lastStartBytes: 0,
      lastDigest: chunkDigestOf(file.subarray(0, 8 * MIB)),
    });
    socket.destroy();
    assert.equal((await bench.patch(id, 8 * MIB, file.subarray(8 * MIB))).status, 200);
    await bench.assertObject(id, file);
  });

  test('[file-t349] a client that stops in the middle of a part has what it sent in the store while its chunk is still open, and a kill then loses none of it; no offset counts a byte before it is kept', async () => {
    const bench = await Bench.start(place);
    const { store } = bench;
    const file = randomBytes(12 * MIB);
    const id = await bench.create(file.length);
    const appendPart = vi.spyOn(store, 'appendPart');
    // The first part fills; 2 MiB of the second one arrive, then the client is silent.
    const arrived = PART + 2 * MIB;
    const socket = bench.open(id, 0, 11 * MIB);
    socket.write(file.subarray(0, arrived));
    await vi.waitFor(
      () => {
        assert.equal(appendPart.mock.calls.length, 1);
      },
      { timeout: 10_000 },
    );
    if (store.appendStream !== undefined) {
      const { folder = '' } = store as FilesChunkStore;
      const left = await mkdtemp(join(tmpdir(), 'leyyo-direct-kill-'));
      onTestFinished(() => rm(left, { recursive: true, force: true }));
      // The folder as a kill at some moment leaves it, opened by the next process.
      await vi.waitFor(
        async () => {
          await rm(left, { recursive: true, force: true });
          await cp(folder, left, { recursive: true });
          const name = `killed-${String(++count)}`;
          ChunkedFiles.create(name).configure({ folder: left }).attach();
          const restarted = chunkStores.get(name);
          await restarted.open();
          assert.equal((await restarted.find(id))?.offsetBytes, arrived);
          const kept = new Uint8Array(2 * MIB);
          assert.equal(await restarted.read?.(id, PART, kept), kept.length);
          assert.equal(sha256(kept), sha256(file.subarray(PART, arrived)));
        },
        { timeout: 10_000, interval: 50 },
      );
    }
    // The chunk is still open: the running process has told nobody of the bytes past the part.
    assert.equal((await store.find(id))?.offsetBytes, PART);
    socket.write(file.subarray(arrived, 11 * MIB));
    await vi.waitFor(
      async () => {
        assert.equal((await store.find(id))?.offsetBytes, 11 * MIB);
      },
      { timeout: 10_000 },
    );
    socket.destroy();
    assert.equal((await bench.patch(id, 11 * MIB, file.subarray(11 * MIB))).status, 200);
    await bench.assertObject(id, file);
  });
});
