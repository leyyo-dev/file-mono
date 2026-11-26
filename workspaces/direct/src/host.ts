import { Injectable, OnReady } from '@leyyo/core';
import { directUploads } from './direct-upload.ts';

/**
 * Puts the routes of `@DirectUpload` into the lifecycle: when the application gets ready it checks
 * that each route's bucket signs links and its hook is attached, so a wrong setup stops the start
 * instead of the first upload.
 */
@Injectable()
export class DirectUploadHost {
  /** Checks every route. */
  @OnReady()
  start(): void {
    directUploads.check();
  }
}
