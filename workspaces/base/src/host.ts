import { Injectable, OnBootstrap, OnShutdown, OnVerify } from '@leyyo/core';
import { fileHooks } from './file-hooks.ts';

/**
 * Puts the file hooks into the lifecycle: at bootstrap it attaches the setups left without
 * `.attach()` and opens every hook, so the routes and repositories that call them find them ready;
 * at shutdown, after the calls drained, it closes them. A hook attached after `start` ran (inside
 * a ready hook, or while the application runs) is opened as it is attached, the same way.
 */
@Injectable()
export class FileHookHost {
  /** Attaches what is left and opens every hook. */
  @OnBootstrap()
  async start(): Promise<void> {
    await fileHooks.start();
  }

  /**
   * Waits for the hooks attached after `start`, whose open began as they were attached: one that
   * cannot open stops the start here, as in `start`.
   */
  @OnVerify()
  async startLate(): Promise<void> {
    await fileHooks.startLate();
  }

  /** Closes every hook. */
  @OnShutdown()
  async stop(): Promise<void> {
    await fileHooks.stop();
  }
}
