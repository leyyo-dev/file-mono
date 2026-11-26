import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { fileHooks } from './file-hooks.ts';

/**
 * Puts the file hooks into the lifecycle: at bootstrap it attaches the setups left without
 * `.attach()` and opens every hook, so the routes and repositories that call them find them ready;
 * at shutdown, after the calls drained, it closes them.
 */
@Injectable()
export class FileHookHost {
  /** Attaches what is left and opens every hook. */
  @OnBootstrap()
  async start(): Promise<void> {
    await fileHooks.start();
  }

  /** Closes every hook. */
  @OnShutdown()
  async stop(): Promise<void> {
    await fileHooks.stop();
  }
}
