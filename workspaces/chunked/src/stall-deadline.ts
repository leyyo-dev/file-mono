import { ChunkedUploadStalledError } from './errors/chunked-upload-stalled.error.ts';

/**
 * The deadline of one stall of an assembly: it expires when no progress was reported for `stallMs`,
 * and every `renew` (a chunk read, a part written, bytes taken by the bucket) starts the wait again.
 * So a slow but progressing upload never runs out of time; a read, a write or a storage call that
 * hangs does, with `ChunkedUploadStalledError`. Each assembly makes its own.
 */
export class StallDeadline {
  /** Aborted when the deadline expires (its reason is the stall error) or when it is canceled. */
  readonly signal: AbortSignal;
  private readonly _controller = new AbortController();
  private readonly _stallMs: number;
  private readonly _timer: NodeJS.Timeout;
  private _error: ChunkedUploadStalledError | undefined;
  private _isStopped = false;

  /** Starts the wait of the first stall. */
  constructor(stallMs: number) {
    this._stallMs = stallMs;
    this.signal = this._controller.signal;
    this._timer = setTimeout(() => {
      this._expire();
    }, stallMs);
    this._timer.unref();
  }

  /** Progress was made: the wait for the next stall starts again. */
  renew(): void {
    if (!this._isStopped && !this.signal.aborted) {
      this._timer.refresh();
    }
  }

  /** Aborts the work still bound to the deadline, with `reason`; the deadline no longer expires. */
  cancel(reason: unknown): void {
    this.stop();
    if (!this.signal.aborted) {
      this._controller.abort(reason);
    }
  }

  /** Ends the deadline without aborting anything: the assembly settled. */
  stop(): void {
    this._isStopped = true;
    clearTimeout(this._timer);
  }

  /** Whether `error` is the stall error of this deadline. */
  isStall(error: unknown): boolean {
    return this._error !== undefined && error === this._error;
  }

  /**
   * The result of `work`, or the reason of the signal once it aborts first: a call that hangs is
   * left behind (its late result or failure is dropped).
   */
  async bound<T>(work: Promise<T>): Promise<T> {
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      aborted.reject(this.signal.reason);
    };
    this.signal.addEventListener('abort', onAbort, { once: true });
    if (this.signal.aborted) {
      onAbort();
    }
    try {
      return await Promise.race([work, aborted.promise]);
    } finally {
      this.signal.removeEventListener('abort', onAbort);
    }
  }

  private _expire(): void {
    if (this._isStopped || this.signal.aborted) {
      return;
    }
    this._error = new ChunkedUploadStalledError({ stallMs: this._stallMs });
    this._controller.abort(this._error);
  }
}
