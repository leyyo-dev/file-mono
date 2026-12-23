import { afterEach, describe, test, onTestFinished, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { backgroundWork, config, DeveloperError, provider, developerWarnings } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketMemory } from '@leyyo/bucket/testing';
import { buckets } from '@leyyo/bucket';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UPLOAD_FILE_PREFIX, uploadFiles } from '@leyyo/server';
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

  test("[file-t28] a chunk over the store's limit stops the start", async () => {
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

  test('[file-t270] an empty reason of the option never hides the variable: the memory chunk store runs and is logged once with the reason of the variable', async () => {
    config.load({
      sources: [
        testTool.source({
          DEPLOY_ENV: 'production',
          FILE_CHUNKED_MEMORY_REASON: 'a preview deploy',
        }),
      ],
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    chunkStores.attachMemory('demo', { memory: { reason: ' ' } });
    const uploader = ChunkedUploader.create().store('demo').attach();
    await chunkedUploaders.start();
    assert.ok(uploader.isOpen);
    await chunkedUploaders.stop();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.file.chunked.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[file-t271] an uploader that never opens checks its memory store when it first reaches for it: refused without a reason and nothing kept, logged once with one', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      vi.unstubAllEnvs();
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.file.chunked.memory.exception')
        .map((c) => c[2]);
    const refused = (uploader: ChunkedUploader): string | undefined =>
      keyOf(testTool.errorOf(() => uploader.store));
    chunkStores.attachMemory('early');
    const early = ChunkedUploader.create('early').store('early').attach();
    // Before the config stage the variable cannot be read: nothing is decided yet.
    assert.equal(early.store, chunkStores.get('early'));
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
    assert.equal(refused(early), 'leyyo.file.chunked.memory-refused');
    const kept = chunkStores.attachMemory('bare');
    const bare = ChunkedUploader.create('bare').store('bare').attach();
    assert.equal(refused(bare), 'leyyo.file.chunked.memory-refused');
    assert.equal(refused(bare), 'leyyo.file.chunked.memory-refused');
    assert.deepEqual(await kept.expired(Number.MAX_SAFE_INTEGER, 10), [], 'nothing is kept');
    assert.deepEqual(logged(), []);

    chunkStores.attachMemory('stated', { memory: { reason: 'one pod' } });
    const stated = ChunkedUploader.create('stated').store('stated').attach();
    assert.equal(stated.store, chunkStores.get('stated'));
    assert.equal(stated.store, chunkStores.get('stated'));
    await stated.open();
    await stated.close();
    assert.deepEqual(
      logged().map((i) => i?.['reason']),
      ['one pod'],
    );
    assert.match(String(logged()[0]?.['hint']), /taken as given and cannot be checked/);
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
