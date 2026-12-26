import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { crc32 } from 'node:zlib';
import { createChunkDigest } from '@leyyo/file-chunked';

describe('the digest of a chunk (nvl-1056)', () => {
  test('[file-t346] a CRC-32 as 8 hex digits, the same in pieces as whole; a copy goes on alone', () => {
    const bytes = new Uint8Array(3000).map((_, i) => i % 251);
    const whole = createChunkDigest().update(bytes).digest('hex');
    assert.equal(whole, crc32(bytes).toString(16).padStart(8, '0'));
    assert.match(whole, /^[0-9a-f]{8}$/);

    const pieces = createChunkDigest().update(bytes.subarray(0, 1000));
    const copy = pieces.copy();
    pieces.update(bytes.subarray(1000));
    assert.equal(pieces.digest('hex'), whole);
    assert.equal(
      copy.digest('hex'),
      createChunkDigest().update(bytes.subarray(0, 1000)).digest('hex'),
    );
    assert.equal(createChunkDigest().digest('hex'), '00000000');
  });
});
