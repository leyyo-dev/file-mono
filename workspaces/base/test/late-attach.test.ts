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
import { FileHookHost, FileHookSetup, fileHooks } from '@leyyo/file';
import { FileHookMemory } from '@leyyo/file/testing';

afterEach(async () => {
  await testResets.$testRun();
});

/** What the hooks of a test were asked, in order, and the failure the next open ends with. */
const seen: { calls: string[]; failure: Error | undefined } = { calls: [], failure: undefined };

/** A hook that tells of its open and close, and fails to open when the test says so. */
class TracedHook extends FileHookMemory {
  static override create(name?: string): FileHookSetup<TracedHook> {
    return new FileHookSetup(name, (n) => new TracedHook(n));
  }

  override async open(): Promise<void> {
    seen.calls.push(`open ${this.name}`);
    await Promise.resolve();
    if (seen.failure !== undefined) {
      throw seen.failure;
    }
  }

  override close(): Promise<void> {
    seen.calls.push(`close ${this.name}`);
    return Promise.resolve();
  }
}

/** Attaches a traced hook of the name. */
const attach = (name: string): TracedHook => TracedHook.create(name).attach();

/** What the application does in a ready hook: after the bootstrap hook of the host. */
const steps: { ready: () => void } = { ready: () => undefined };

@Injectable()
class AppSetup {
  @OnReady()
  ready(): void {
    steps.ready();
  }
}

describe('a file hook attached after the bootstrap hook of the host (record-39)', () => {
  test('[file-t279] it is opened as it is attached and closed with the others; one that cannot open fails the start inside it, and is logged, never thrown into the attach, once the application runs', async () => {
    seen.calls = [];
    seen.failure = undefined;
    attach('main');
    steps.ready = () => {
      attach('in-ready');
    };
    const lifecycle = testTool.lifecycle([FileHookHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      assert.deepEqual(seen.calls, ['open main', 'open in-ready']);
      // While the application runs.
      attach('running');
      assert.deepEqual(seen.calls, ['open main', 'open in-ready', 'open running']);
      // One that cannot open: the attach returns the hook, the failure goes to the log.
      seen.failure = new ServiceUnavailableError({ hook: 'down' });
      assert.equal(attach('down').name, 'down');
      await testTool.until(() =>
        lines.some((l) => l.message === 'a file hook attached after the start failed to open'),
      );
      assert.equal(fileHooks.find('down')?.name, 'down');
    } finally {
      seen.failure = undefined;
      await lifecycle.stop();
    }
    assert.deepEqual(seen.calls.slice(4), [
      'close main',
      'close in-ready',
      'close running',
      'close down',
    ]);
    // Inside the start: the host waits for the open at verify, and the start fails with its error.
    await testResets.$testRun();
    seen.failure = new ServiceUnavailableError({ hook: 'in-ready' });
    steps.ready = () => {
      attach('in-ready');
    };
    const failing = testTool.lifecycle([FileHookHost, AppSetup]);
    const error = (await testTool.rejectionOf(failing.start())) as BaseError;
    testMatch.like(error.params, { stage: 'verify', target: 'FileHookHost', member: 'startLate' });
    assert.ok(error.$causes[0] instanceof ServiceUnavailableError, String(error.$causes[0]));
  });

  test('[file-t283] opened() waits for a hook that still opens and gives its error to who waited; get() does not wait', async () => {
    seen.calls = [];
    seen.failure = undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([FileHookHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      let isOpen = false;
      class SlowHook extends TracedHook {
        static override create(name?: string): FileHookSetup<SlowHook> {
          return new FileHookSetup(name, (n) => new SlowHook(n));
        }

        override async open(): Promise<void> {
          await super.open();
          isOpen = true;
        }
      }
      SlowHook.create('slow').attach();
      assert.equal(fileHooks.get('slow').name, 'slow');
      assert.equal(isOpen, false);
      assert.equal((await fileHooks.opened('slow')).name, 'slow');
      assert.equal(isOpen, true);
      // The failure is the waiter's too; a later call goes to the hook.
      const failure = new ServiceUnavailableError({ hook: 'down' });
      seen.failure = failure;
      attach('down');
      assert.equal(await testTool.rejectionOf(fileHooks.opened('down')), failure);
      assert.equal((await fileHooks.opened('down')).name, 'down');
      assert.equal(lines.filter((l) => l.level === 'error').length, 1);
      await assert.rejects(fileHooks.opened('none'), { message: /No file hook is named "none"/ });
    } finally {
      seen.failure = undefined;
      await lifecycle.stop();
    }
  });
});
