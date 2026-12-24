import { Injectable, OnDrain, OnReady, OnVerify, type HookCall } from '@leyyo/core';
import { HttpServerHost } from '@leyyo/server';
import { chunkedUploaders } from './chunked-uploader.ts';
import { uploadFlow } from './upload-flow.ts';

/**
 * Puts the chunked uploaders into the lifecycle: when the application gets ready it checks the
 * setups and the routes of `@ChunkedUpload`, opens the stores and starts the sweeps of expired
 * uploads; when it drains, after the HTTP server closed, it waits for the chunks being written and
 * stops the sweeps. An uploader attached after `start` ran (inside a ready hook that runs after it,
 * or while the application runs) is opened as it is attached, the same way, and a call of its
 * routes waits for it. The routes of a class loaded after `start` are checked at `startLate`, those
 * of a class loaded while the application runs (a `@Lazy()` controller) at their first call.
 */
@Injectable()
export class ChunkedUploadHost {
  /** Checks and opens every uploader. */
  @OnReady()
  async start(): Promise<void> {
    await chunkedUploaders.start();
  }

  /**
   * Waits for the uploaders attached after `start`, whose open began as they were attached: one
   * that cannot open stops the start here, as in `start`; then checks the routes loaded since.
   */
  @OnVerify()
  async startLate(): Promise<void> {
    await chunkedUploaders.startLate();
  }

  /**
   * After the HTTP server closed (its drain cut the chunks still arriving), waits for the chunks
   * being written, so a cut chunk keeps its bytes as after any cut (file-233), then stops the
   * sweeps. The stores close later, at shutdown.
   */
  @OnDrain({ after: [HttpServerHost] })
  async stop(call?: HookCall): Promise<void> {
    await uploadFlow.settle(call?.signal);
    await chunkedUploaders.stop();
  }
}
