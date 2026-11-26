import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { errorHeaders } from '@leyyo/core';
import { byteRanges } from '@leyyo/file-download';
import { FileRangeError } from '@leyyo/server';

describe('byteRanges', () => {
  test('[file-t87] reads one bytes range, answers the whole file for others, refuses one past the end', () => {
    assert.deepEqual(byteRanges.parse('bytes=0-9', 100), { startBytes: 0, endBytes: 9 });
    assert.deepEqual(byteRanges.parse('bytes=90-', 100), { startBytes: 90, endBytes: 99 });
    assert.deepEqual(byteRanges.parse('bytes=95-500', 100), { startBytes: 95, endBytes: 99 });
    assert.deepEqual(byteRanges.parse('bytes=-10', 100), { startBytes: 90, endBytes: 99 });
    assert.deepEqual(byteRanges.parse('bytes=-500', 100), { startBytes: 0, endBytes: 99 });
    assert.equal(byteRanges.parse(undefined, 100), undefined);
    assert.equal(byteRanges.parse('items=0-9', 100), undefined);
    assert.equal(byteRanges.parse('bytes=0-9,20-29', 100), undefined);
    assert.equal(byteRanges.parse('bytes=9-1', 100), undefined);
    assert.equal(byteRanges.parse('bytes=x', 100), undefined);
    assert.equal(byteRanges.contentRange({ startBytes: 0, endBytes: 9 }, 100), 'bytes 0-9/100');
    for (const [header, size] of [
      ['bytes=100-', 100],
      ['bytes=-0', 100],
      ['bytes=0-', 0],
    ] as const) {
      assert.throws(
        () => byteRanges.parse(header, size),
        (e: unknown) =>
          e instanceof FileRangeError &&
          errorHeaders.of(e)?.['Content-Range'] === `bytes */${String(size)}`,
      );
    }
  });

  test('[file-t88] compares entity tags: If-None-Match weakly, If-Range strongly', () => {
    assert.equal(byteRanges.isNotModified('"a"', '"a"'), true);
    assert.equal(byteRanges.isNotModified('W/"a", "b"', '"a"'), true);
    assert.equal(byteRanges.isNotModified('*', '"a"'), true);
    assert.equal(byteRanges.isNotModified('"b"', '"a"'), false);
    assert.equal(byteRanges.isNotModified(undefined, '"a"'), false);
    assert.equal(byteRanges.isRangeValid(undefined, '"a"'), true);
    assert.equal(byteRanges.isRangeValid('"a"', '"a"'), true);
    assert.equal(byteRanges.isRangeValid('W/"a"', '"a"'), false);
    assert.equal(byteRanges.isRangeValid('Wed, 21 Oct 2015 07:28:00 GMT', '"a"'), false);
  });
});
