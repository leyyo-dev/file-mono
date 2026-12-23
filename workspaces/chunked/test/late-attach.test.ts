import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  Injectable,
  logger,
  OnReady,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ChunkedUploader,
  ChunkedUploadHost,
  chunkedUploaders,
  chunkStores,
  type ChunkStore,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

afterEach(async () => {
  chunkedUploaders.$testReset();
  await testResets.$testRun();
});

/** A memory store that counts its opens, fails them when told, and holds one expired upload. */
interface TracedStore {
  readonly store: ChunkStore;
  opens: number;
  failure: Error | undefined;
}

const tracedStore = async (name: string): Promise<TracedStore> => {
  const store = memoryChunkStore();
  const open = store.open.bind(store);
  const traced: TracedStore = { store, opens: 0, failure: undefined };
  Object.defineProperty(store, 'open', {
    value: async (): Promise<void> => {
      traced.opens++;
      if (traced.failure !== undefined) {
        throw traced.failure;
      }
      await open();
    },
  });
  await store.create({
    id: `${name}-expired`,
    uploader: name,
    route: 'Files.upload',
    callerKey: 'caller',
    lengthBytes: 3,
    offsetBytes: 0,
    metadata: {},
    state: 'uploading',
    createdAtMs: 0,
    expiresAtMs: 1,
  });
  return traced;
};

/** Attaches a store and the uploader of the same name on it. */
const attach = (name: string, traced: TracedStore): ChunkedUploader => {
  chunkStores.attach(name, traced.store);
  return ChunkedUploader.create(name).store(name).options({ sweepIntervalMs: 0 }).attach();
};

/** What the application does in a ready hook that runs after the host's. */
const steps: { ready: () => void } = { ready: () => undefined };

@Injectable()
class AppSetup {
  @OnReady({ after: [ChunkedUploadHost] })
  ready(): void {
    steps.ready();
  }
}

describe('a chunked uploader and its store attached after the ready hook of the host (record-39)', () => {
  test('[file-t280] the uploader is opened as it is attached: its store opens and its expired uploads are swept; one that cannot open fails the start inside it, and is logged, never thrown into the attach, once the application runs', async () => {
    const first = await tracedStore('first');
    const inReady = await tracedStore('in-ready');
    const running = await tracedStore('running');
    const down = await tracedStore('down');
    attach('first', first);
    const late: ChunkedUploader[] = [];
    steps.ready = () => {
      late.push(attach('in-ready', inReady));
    };
    const lifecycle = testTool.lifecycle([ChunkedUploadHost, AppSetup]);
    const lines = logger.$testCapture();
    await lifecycle.start();
    try {
      assert.equal(first.opens, 1);
      assert.equal(inReady.opens, 1);
      assert.equal(late[0]?.isOpen, true);
      assert.equal(await inReady.store.find('in-ready-expired'), undefined);
      // While the application runs.
      const uploader = attach('running', running);
      await testTool.until(() => uploader.isOpen);
      assert.equal(running.opens, 1);
      assert.equal(await running.store.find('running-expired'), undefined);
      // One that cannot open: the attach returns the uploader, the failure goes to the log.
      down.failure = new ServiceUnavailableError({ store: 'down' });
      const failed = attach('down', down);
      await testTool.until(() =>
        lines.some(
          (l) => l.message === 'a chunked uploader attached after the start failed to open',
        ),
      );
      assert.equal(failed.isOpen, false);
      assert.equal(chunkedUploaders.find('down'), failed);
    } finally {
      await lifecycle.stop();
    }
    // Inside the start: the host waits for the open at verify, and the start fails with its error.
    chunkedUploaders.$testReset();
    await testResets.$testRun();
    const broken = await tracedStore('in-ready');
    broken.failure = new ServiceUnavailableError({ store: 'in-ready' });
    steps.ready = () => {
      attach('in-ready', broken);
    };
    const failing = testTool.lifecycle([ChunkedUploadHost, AppSetup]);
    const error = (await testTool.rejectionOf(failing.start())) as BaseError;
    testMatch.like(error.params, {
      stage: 'verify',
      target: 'ChunkedUploadHost',
      member: 'startLate',
    });
    assert.ok(error.$causes[0] instanceof ServiceUnavailableError, String(error.$causes[0]));
  });
});
