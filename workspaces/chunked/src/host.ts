import { Injectable, OnDrain, OnReady, type HookCall } from '@leyyo/core';
import { HttpServerHost } from '@leyyo/server';
import { chunkedUploaders } from './chunked-uploader.ts';
import { uploadFlow } from './upload-flow.ts';

/**
 * Puts the chunked uploaders into the lifecycle: when the application gets ready it checks the
 * setups and the routes of `@ChunkedUpload`, opens the stores and starts the sweeps of expired
 * uploads; when it drains, after the HTTP server closed, it waits for the chunks being written and
 * stops the sweeps.
 */
@Injectable()
export class ChunkedUploadHost {
  /** Checks and opens every uploader. */
  @OnReady()
  async start(): Promise<void> {
    await chunkedUploaders.start();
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
