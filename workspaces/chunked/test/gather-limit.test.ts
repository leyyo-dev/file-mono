import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { GatherLimit } from '../src/gather-limit.ts';

/** Whether a limit was reached after `ms` more. */
async function isReachedAfter(limit: GatherLimit, ms: number): Promise<boolean> {
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([limit.reached.then(() => true), Promise.resolve().then(() => false)]);
}

describe('how long the bytes of a part gather in memory (file-348)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('[file-t350] 100 ms without a new piece end it, a second in all; before the first piece only the second counts', async () => {
    const silent = new GatherLimit();
    assert.equal(await isReachedAfter(silent, 990), false);
    assert.equal(await isReachedAfter(silent, 20), true);

    const stopped = new GatherLimit();
    stopped.renew();
    assert.equal(await isReachedAfter(stopped, 90), false);
    assert.equal(await isReachedAfter(stopped, 20), true);
    stopped.stop();

    const steady = new GatherLimit();
    for (let ms = 0; ms < 990; ms += 90) {
      steady.renew();
      assert.equal(await isReachedAfter(steady, 90), false, String(ms));
    }
    steady.renew();
    assert.equal(await isReachedAfter(steady, 20), true);
    steady.stop();
  });

  test('[file-t351] a piece that waited in the socket behind a busy event loop still counts, and nothing runs after the end', async () => {
    const limit = new GatherLimit();
    limit.renew();
    // The timer ran out while the loop was busy; the socket is read before the check.
    vi.advanceTimersToNextTimer();
    limit.renew();
    assert.equal(await isReachedAfter(limit, 50), false);
    limit.stop();
    assert.equal(vi.getTimerCount(), 0);
  });
});
