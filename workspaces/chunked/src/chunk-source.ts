import { createChunkDigest, type ChunkDigest } from './chunk-digest.ts';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { GatherLimit } from './gather-limit.ts';

/**
 * How many bytes `fill` takes before it lets other work of the event loop run: a socket that has
 * the bytes ready hands over up to 2 MiB in one turn, all copied and hashed in it.
 */
const TURN_BYTES = 512 * 1024;

/** The bytes of one chunk as they arrive, taken a part at a time or handed on as they come. */
export class ChunkSource {
  private readonly _pieces: AsyncIterator<Uint8Array>;
  private readonly _hash = createChunkDigest();
  private _sizeBytes = 0;
  /** What is left of the last piece: the bytes behind a full part. */
  private _left: Uint8Array | undefined;
  /** The read that runs; kept when `fill` stops waiting for it, so its piece is never lost. */
  private _reading: Promise<IteratorResult<Uint8Array, unknown>> | undefined;
  private _isEnded = false;
  private _failure: { readonly error: unknown } | undefined;

  constructor(stream: AsyncIterable<Uint8Array>) {
    this._pieces = stream[Symbol.asyncIterator]();
  }

  /** The digest of the bytes `fill` and `drain` took so far, to go on from. */
  get hash(): ChunkDigest {
    return this._hash.copy();
  }

  /** The bytes `fill` and `drain` took so far. */
  get sizeBytes(): number {
    return this._sizeBytes;
  }

  /**
   * Fills `into` from `at` on and gives where it stopped: at the end of `into`, or before it when
   * the bytes ended, their source failed (`rest` throws the failure) or `limit` was reached first.
   */
  async fill(into: Uint8Array, at: number, limit?: GatherLimit): Promise<number> {
    let filled = at;
    let turnBytes = 0;
    while (filled < into.length) {
      const piece = await this._next(limit?.reached);
      if (piece === undefined) {
        break;
      }
      limit?.renew();
      const taken = piece.subarray(0, into.length - filled);
      into.set(taken, filled);
      this._take(taken);
      filled += taken.length;
      this._left = taken.length < piece.length ? piece.subarray(taken.length) : undefined;
      turnBytes += taken.length;
      if (turnBytes >= TURN_BYTES) {
        turnBytes = 0;
        await nextTurn();
      }
    }
    return filled;
  }

  /** Whether no byte is left; waits for the next piece or the end. A failure is not an end. */
  async isEnded(): Promise<boolean> {
    this._left = await this._next();
    return this._left === undefined && this._failure === undefined;
  }

  /**
   * The bytes not taken yet as they arrive, behind `first` (bytes `fill` took that were not kept).
   * They are not counted into `hash` and `sizeBytes`: who reads them does.
   * @yields {Uint8Array} The pieces, in order.
   * @throws {unknown} The failure of the source, after the bytes before it.
   */
  async *rest(first: Uint8Array): AsyncGenerator<Uint8Array> {
    if (first.length > 0) {
      yield first;
    }
    for (;;) {
      const piece = await this._next();
      this._left = undefined;
      if (piece === undefined) {
        break;
      }
      yield piece;
    }
    if (this._failure !== undefined) {
      throw this._failure.error;
    }
  }

  /**
   * Reads the rest and drops it, counted into `hash` and `sizeBytes`.
   * @throws {unknown} The failure of the source.
   */
  async drain(): Promise<void> {
    for await (const piece of this.rest(new Uint8Array(0))) {
      this._take(piece);
    }
  }

  /**
   * Reads what is left and drops it; nobody waits for it: the source is the body of a request,
   * and one left half read keeps its connection busy, so the client's next request waits.
   */
  async release(): Promise<void> {
    this._left = undefined;
    while ((await this._next()) !== undefined) {
      // Dropped.
    }
  }

  private _take(bytes: Uint8Array): void {
    this._hash.update(bytes);
    this._sizeBytes += bytes.length;
  }

  /** The next bytes; `undefined` at the end, at a failure (kept) or once `late` settled. */
  private async _next(late?: Promise<undefined>): Promise<Uint8Array | undefined> {
    if (this._left !== undefined) {
      return this._left;
    }
    while (!this._isEnded) {
      this._reading ??= this._pieces.next();
      try {
        const read = await (late === undefined
          ? this._reading
          : Promise.race([this._reading, late]));
        if (read === undefined) {
          return undefined;
        }
        this._reading = undefined;
        if (read.done === true) {
          this._isEnded = true;
        } else if (read.value.length > 0) {
          return read.value;
        }
      } catch (e) {
        this._isEnded = true;
        this._failure = { error: e };
      }
    }
    return undefined;
  }
}
