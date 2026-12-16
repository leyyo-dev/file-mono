import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { backgroundWork, config, DeveloperError, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketMemory } from '@leyyo/bucket/testing';
import { buckets } from '@leyyo/bucket';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UPLOAD_FILE_PREFIX, uploadFiles } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  chunkStores,
  type ChunkedFile,
  type ChunkStore,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

afterEach(() => {
  config.$testReset();
  chunkedUploaders.$testReset();
  backgroundWork.$testReset();
  provider.$testClear('http-server');
  buckets.$testReset();
});

/** The key of a developer error, or `undefined`. */
const keyOf = (error: unknown): string | undefined =>
  error instanceof DeveloperError ? error.code : undefined;

describe('the setup of an uploader', () => {
  test('[file-t25] names its store (main by default), takes each method once, a kebab-case name, and a name once', () => {
    assert.equal(ChunkedUploader.create('a').attach().storeName, 'main');
    const twice = ChunkedUploader.create('b').store('b');
    assert.equal(
      keyOf(testTool.errorOf(() => twice.store('b'))),
      'leyyo.file.chunked.setup-repeated',
    );
    assert.equal(
      keyOf(testTool.errorOf(() => ChunkedUploader.create('Not Kebab'))),
      'leyyo.file.chunked.invalid-name',
    );
    twice.attach();
    assert.equal(keyOf(testTool.errorOf(() => twice.attach())), 'leyyo.file.chunked.attached');
    const again = ChunkedUploader.create('b');
    assert.equal(keyOf(testTool.errorOf(() => again.attach())), 'leyyo.file.chunked.name-taken');
    const zero = ChunkedUploader.create('c').options({ maxActivePerCaller: 0 });
    assert.equal(keyOf(testTool.errorOf(() => zero.attach())), 'leyyo.file.chunked.invalid-option');
  });

  test('[file-t26] the pool finds uploaders by name, main by default, and refuses a setup never attached at the start', async () => {
    const main = ChunkedUploader.create().attach();
    assert.equal(chunkedUploaders.get(), main);
    assert.equal(chunkedUploaders.find('other'), undefined);
    assert.deepEqual(chunkedUploaders.list(), [main]);
    assert.equal(
      keyOf(testTool.errorOf(() => chunkedUploaders.get('other'))),
      'leyyo.file.chunked.not-found',
    );
    ChunkedUploader.create('left');
    const error = await testTool.rejectionOf(chunkedUploaders.start());
    assert.equal(keyOf(error), 'leyyo.file.chunked.not-attached');
  });
});

describe('the start checks of @ChunkedUpload', () => {
  test('[file-t27] a route whose uploader was never attached stops the start', async () => {
    class Routes {
      @ChunkedUpload({ chunkSizeBytes: 1024, uploader: 'avatars' })
      uploaded(file: ChunkedFile): ChunkedFile {
        return file;
      }
    }
    assert.ok(typeof Routes === 'function');
    ChunkedUploader.create().attach();
    const error = await testTool.rejectionOf(chunkedUploaders.start());
    assert.equal(keyOf(error), 'leyyo.file.chunked.uploader-missing');
  });

  test("[file-t28] a chunk over the store's limit or the server's body limit stops the start", async () => {
    const small: ChunkStore = { ...memoryChunkStore(), name: 'small', maxChunkBytes: 100 };
    class Routes {
      @ChunkedUpload({ chunkSizeBytes: 4096 })
      uploaded(file: ChunkedFile): ChunkedFile {
        return file;
      }
    }
    assert.ok(typeof Routes === 'function');
    chunkStores.attach('small', small);
    ChunkedUploader.create().store('small').attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(chunkedUploaders.start())),
      'leyyo.file.chunked.chunk-over-store',
    );
    chunkedUploaders.$testReset();
    class Bigger {
      @ChunkedUpload({ chunkSizeBytes: 4096 })
      uploaded(file: ChunkedFile): ChunkedFile {
        return file;
      }
    }
    assert.ok(typeof Bigger === 'function');
    NodeHttpProvider.create().http({ port: 0, bodyLimitBytes: 1000 }).attach();
    ChunkedUploader.create().attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(chunkedUploaders.start())),
      'leyyo.file.chunked.chunk-over-body-limit',
    );
  });

  test('[file-t29] a route of as bucket needs a target; a target that is no bucket stops the start', async () => {
    class Routes {
      @ChunkedUpload({ chunkSizeBytes: 1024, as: 'bucket' })
      uploaded(file: ChunkedFile): ChunkedFile {
        return file;
      }
    }
    assert.ok(typeof Routes === 'function');
    ChunkedUploader.create().attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(chunkedUploaders.start())),
      'leyyo.file.chunked.no-target',
    );
    chunkedUploaders.$testReset();
    ChunkedUploader.create().target('missing').attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(chunkedUploaders.start())),
      'leyyo.file.chunked.bucket-not-found',
    );
    chunkedUploaders.$testReset();
    const bucket = BucketMemory.create('files').configure({}).attach();
    const uploader = ChunkedUploader.create().target('files').attach();
    await chunkedUploaders.start();
    assert.equal(uploader.target, bucket);
    await chunkedUploaders.stop();
  });

  test('[file-t30] wrong options fail where the decorator is made; as buffer needs a maxSizeBytes of at most 256 MiB', () => {
    for (const options of [
      { chunkSizeBytes: 0 },
      { chunkSizeBytes: 1.5 },
      { chunkSizeBytes: 1024, maxSizeBytes: -1 },
      { chunkSizeBytes: 1024, as: 'buffer' as const },
      { chunkSizeBytes: 1024, as: 'buffer' as const, maxSizeBytes: 268_435_457 },
      { chunkSizeBytes: 1024, as: 'disk' as 'path' },
    ]) {
      assert.equal(
        keyOf(testTool.errorOf(() => ChunkedUpload(options))),
        'leyyo.file.chunked.invalid-option',
        JSON.stringify(options),
      );
    }
  });
});

describe('the sweep of an uploader', () => {
  test('[file-t217] a memory store is refused in production without a reason', async () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
    ChunkedUploader.create().attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(chunkedUploaders.start())),
      'leyyo.file.chunked.memory-refused',
    );
  });

  test('[file-t237] chunkStores: memory main made lazily, a reason lets memory run in production, names are checked', async () => {
    assert.equal(chunkStores.find(), undefined);
    const main = chunkStores.get();
    assert.equal(chunkStores.get('main'), main);
    assert.deepEqual(chunkStores.names, ['main']);
    assert.equal(
      keyOf(testTool.errorOf(() => chunkStores.get('other'))),
      'leyyo.file.chunked.store-unknown',
    );
    assert.equal(
      keyOf(testTool.errorOf(() => chunkStores.attachMemory())),
      'leyyo.file.chunked.store-name-taken',
    );
    assert.equal(
      keyOf(testTool.errorOf(() => chunkStores.attachMemory('Not Kebab'))),
      'leyyo.file.chunked.invalid-name',
    );
    chunkStores.$testReset();
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
    chunkStores.attachMemory('demo', { memory: { reason: 'one pod of a demo' } });
    const uploader = ChunkedUploader.create().store('demo').attach();
    await chunkedUploaders.start();
    assert.ok(uploader.isOpen);
    assert.equal(uploader.store, chunkStores.get('demo'));
    await chunkedUploaders.stop();
    const unknown = ChunkedUploader.create('lost').store('lost').attach();
    assert.equal(
      keyOf(await testTool.rejectionOf(unknown.open())),
      'leyyo.file.chunked.store-unknown',
    );
  });

  test('[file-t222] a store without a call of the fenced completion (renewClaim) stops the start', async () => {
    const store = memoryChunkStore();
    const old: ChunkStore = Object.assign(Object.create(store) as ChunkStore, {
      renewClaim: undefined,
    });
    chunkStores.attach('old-store', old);
    const uploader = ChunkedUploader.create('old-store').store('old-store').attach();
    const error = await testTool.rejectionOf(uploader.open());
    assert.equal(keyOf(error), 'leyyo.file.chunked.store-completion-unsupported');
    assert.ok(error instanceof DeveloperError);
    assert.deepEqual(error.params['missing'], ['renewClaim']);
  });

  test('[file-t133] a running sweep is deferred work of backgroundWork, so the stop waits for it', async () => {
    const store = memoryChunkStore();
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The sweep at open answers at once; the next one waits until the test releases it.
    const holding: ChunkStore = Object.assign(Object.create(store) as ChunkStore, {
      expired: async (nowMs: number, limit: number) => {
        calls++;
        if (calls > 1) {
          await held;
        }
        return store.expired(nowMs, limit);
      },
    });
    chunkStores.attach('held', holding);
    const uploader = ChunkedUploader.create('held')
      .store('held')
      .options({ sweepIntervalMs: 20 })
      .attach();
    await uploader.open();
    await testTool.until(() => calls === 2, { timeoutMs: 1000 });
    assert.equal(backgroundWork.pending, 1);
    await uploader.close();
    release();
    await backgroundWork.settle();
    assert.equal(backgroundWork.pending, 0);
  });
});

describe('the temp files of a crashed process', () => {
  test('[file-t253] open removes the temp files a process that no longer runs left in the temp folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leyyo-chunked-sweep-'));
    try {
      // A process id no process has: the files of a crash before the restart.
      const left = join(dir, `${UPLOAD_FILE_PREFIX}2147483646-left`);
      const other = join(dir, 'not-an-upload.txt');
      await writeFile(left, 'x');
      await writeFile(other, 'y');
      chunkStores.attachMemory('swept');
      const uploader = ChunkedUploader.create('swept')
        .store('swept')
        .options({ tempDir: dir, sweepIntervalMs: 0 })
        .attach();
      await uploader.open();
      assert.deepEqual(await readdir(dir), ['not-an-upload.txt']);
      assert.ok(uploadFiles.newPath(dir).startsWith(join(dir, UPLOAD_FILE_PREFIX)));
      await uploader.close();
    } finally {
      uploadFiles.$testReset();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
