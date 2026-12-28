import { DeveloperError, logger } from '@leyyo/core';
import { ChunkedUploadBusyError } from './errors/chunked-upload-busy.error.ts';
import { ChunkedUploadStalledError } from './errors/chunked-upload-stalled.error.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('StallDeadline'));

/** How a deadline keeps the completion claim of its upload while the assembly makes progress. */
export interface ClaimRenewal {
  /** The least time between two renewals, in milliseconds. */
  readonly everyMs: number;
  /** Moves the claim on; `false` when it was lost. */
  renew(): Promise<boolean>;
}

/**
 * The deadline of one stall of an assembly: it expires when no progress was reported for `stallMs`,
 * and every `renew` (a chunk read, a part written, bytes taken by the bucket) starts the wait again.
 * So a slow but progressing upload never runs out of time; a read, a write or a storage call that
 * hangs does, with `ChunkedUploadStalledError`. Each assembly makes its own. With a
 * `ClaimRenewal`, progress also renews the completion claim (at most every `everyMs`), so an
 * assembly longer than the lease keeps its upload; a lost claim aborts it with
 * `ChunkedUploadBusyError` (423).
 */
export class StallDeadline {
  /** Aborted when the deadline expires (its reason is the stall error) or when it is canceled. */
  readonly signal: AbortSignal;
  private readonly _controller = new AbortController();
  private readonly _stallMs: number;
  private readonly _timer: NodeJS.Timeout;
  private _error: ChunkedUploadStalledError | undefined;
  private _isStopped = false;
  private readonly _renewal: ClaimRenewal | undefined;
  private _renewedAtMs = Date.now();
  private _isRenewing = false;

  /** Starts the wait of the first stall; the claim was just taken (or renewed). */
  constructor(stallMs: number, renewal?: ClaimRenewal) {
    this._stallMs = stallMs;
    this._renewal = renewal;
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
      this._renewClaim();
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

  /**
   * Renews the claim when the last renewal is `everyMs` old and none runs: a lost claim aborts the
   * work with `ChunkedUploadBusyError`, a developer error with itself; any other failure is logged
   * and the next progress tries again (the settlement is fenced by the claim anyway).
   */
  private _renewClaim(): void {
    const renewal = this._renewal;
    const nowMs = Date.now();
    if (renewal === undefined || this._isRenewing || nowMs - this._renewedAtMs < renewal.everyMs) {
      return;
    }
    this._isRenewing = true;
    this._renewedAtMs = nowMs;
    void Promise.resolve()
      .then(() => renewal.renew())
      .then(
        (isHeld) => {
          if (!isHeld && !this._isStopped) {
            this.cancel(new ChunkedUploadBusyError());
          }
        },
        (e: unknown) => {
          if (e instanceof DeveloperError && !this._isStopped) {
            this.cancel(e);
            return;
          }
          log.warn('the completion claim could not be renewed; the next progress tries again', {
            error: e,
          });
        },
      )
      .finally(() => {
        this._isRenewing = false;
      });
  }

  private _expire(): void {
    if (this._isStopped || this.signal.aborted) {
      return;
    }
    this._error = new ChunkedUploadStalledError({ stallMs: this._stallMs });
    this._controller.abort(this._error);
  }
}
