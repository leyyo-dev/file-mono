import { Injectable, OnDrain, OnReady } from '@leyyo/core';
import { chunkedUploaders } from './chunked-uploader.ts';

/**
 * Puts the chunked uploaders into the lifecycle: when the application gets ready it checks the
 * setups and the routes of `@ChunkedUpload`, opens the stores and starts the sweeps of expired
 * uploads; when it drains it stops the sweeps.
 */
@Injectable()
export class ChunkedUploadHost {
  /** Checks and opens every uploader. */
  @OnReady()
  async start(): Promise<void> {
    await chunkedUploaders.start();
  }

  /** Stops the sweeps. */
  @OnDrain()
  async stop(): Promise<void> {
    await chunkedUploaders.stop();
  }
}
