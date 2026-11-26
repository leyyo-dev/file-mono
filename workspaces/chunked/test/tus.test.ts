import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { UploadMetadataInvalidError } from '@leyyo/file-chunked';
import { tusHeaders } from '../src/tus.ts';

describe('tus headers', () => {
  test('[file-t23] Upload-Metadata gives its decoded values; an empty value may leave out its space', () => {
    const header = `filename ${Buffer.from('çark.png').toString('base64')},is-public,note `;
    const parsed = tusHeaders.metadata(header);
    assert.deepEqual({ ...parsed.values }, { filename: 'çark.png', 'is-public': '', note: '' });
    assert.equal(parsed.raw, header);
    assert.deepEqual({ ...tusHeaders.metadata(undefined).values }, {});
    const proto = tusHeaders.metadata(`__proto__ ${Buffer.from('x').toString('base64')}`);
    assert.equal(Object.getPrototypeOf(proto.values), Object.prototype);
    assert.equal(proto.values['__proto__'], 'x');
  });

  test('[file-t24] Upload-Metadata with a repeated key, a bad value, a control character or too many keys is refused', () => {
    const many = Array.from({ length: 65 }, (_, index) => `k${String(index)} `).join(',');
    for (const header of [
      'a YQ==,a Yg==',
      'a !!!',
      `a ${Buffer.from('x\ny').toString('base64')}`,
      many,
    ]) {
      const error = testTool.errorOf(() => tusHeaders.metadata(header));
      assert.ok(error instanceof UploadMetadataInvalidError, header);
    }
  });
});
