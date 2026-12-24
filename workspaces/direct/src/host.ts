import { Injectable, OnReady, OnVerify } from '@leyyo/core';
import { directUploads } from './direct-upload.ts';

/**
 * Puts the routes of `@DirectUpload` into the lifecycle: when the application gets ready it checks
 * that each route's bucket signs links and its hook is attached, so a wrong setup stops the start
 * instead of the first upload. The routes of a class loaded in a later ready hook are checked at
 * `verify`, those of a class loaded while the application runs at their first call.
 */
@Injectable()
export class DirectUploadHost {
  /** Checks every route. */
  @OnReady()
  start(): void {
    directUploads.check();
  }

  /** Checks the routes loaded since `start`. */
  @OnVerify()
  startLate(): void {
    directUploads.checkLate();
  }
}
