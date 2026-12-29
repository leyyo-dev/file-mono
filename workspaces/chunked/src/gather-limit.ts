/**
 * How long the bytes of a part may gather in memory while the store could write them as they
 * arrive (`appendStream`): a client slower than a part in this time goes to the store, so a kill
 * loses at most this much of what it sent and a slow client holds no part of memory.
 */
const GATHER_MS = 1000;
/**
 * How long gathered bytes wait for the next ones: a client that stopped in the middle of a part
 * has what it sent in the store after this, so a kill then loses nothing (file-348).
 */
const IDLE_MS = 100;

/**
 * How long the bytes of one part may gather in memory before the store takes them: `GATHER_MS` in
 * all, `IDLE_MS` without a new piece. Neither says anything about the offset: it counts a byte only
 * once the bucket or the store has it.
 */
export class GatherLimit {
  private readonly _reached = Promise.withResolvers<undefined>();
  private readonly _total: NodeJS.Timeout;
  private _idle: NodeJS.Timeout | undefined;
  private _check: NodeJS.Immediate | undefined;

  constructor() {
    this._total = setTimeout(() => {
      this._reached.resolve(undefined);
    }, GATHER_MS);
  }

  /** Settles when the bytes should go to the store; never after `stop`. */
  get reached(): Promise<undefined> {
    return this._reached.promise;
  }

  /** A piece came: the wait for the next one starts, or starts again. */
  renew(): void {
    clearImmediate(this._check);
    if (this._idle === undefined) {
      this._idle = setTimeout(() => {
        this._onIdle();
      }, IDLE_MS);
    } else {
      // The same timer again: no new one for each piece.
      this._idle.refresh();
    }
  }

  /** The part is full or given up: nothing is waited for. */
  stop(): void {
    clearTimeout(this._total);
    clearTimeout(this._idle);
    clearImmediate(this._check);
  }

  /**
   * After a busy event loop the timers run before the sockets are read: the pieces that wait
   * there get their turn first, and one of them renews the wait.
   */
  private _onIdle(): void {
    this._check = setImmediate(() => {
      this._reached.resolve(undefined);
    });
  }
}
