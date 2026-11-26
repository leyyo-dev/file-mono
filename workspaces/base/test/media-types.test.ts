import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mediaTypes } from '@leyyo/file';

describe('mediaTypes', () => {
  test('[file-t75] gives extensions and types from one table, inline only for raster images and PDF', () => {
    assert.equal(mediaTypes.extensionOf('image/jpeg'), 'jpg');
    assert.deepEqual(mediaTypes.extensionsOf('IMAGE/JPEG; q=1'), ['jpg', 'jpeg']);
    assert.equal(mediaTypes.extensionOf('text/csv; charset=utf-8'), 'csv');
    assert.equal(
      mediaTypes.extensionOf('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
      'xlsx',
    );
    assert.equal(mediaTypes.extensionOf('application/x-unknown'), undefined);
    assert.equal(mediaTypes.typeOf('.PNG'), 'image/png');
    assert.equal(mediaTypes.typeOf('exe'), undefined);
    assert.equal(mediaTypes.isInlineSafe('image/png'), true);
    assert.equal(mediaTypes.isInlineSafe('application/pdf'), true);
    assert.equal(mediaTypes.isInlineSafe('image/svg+xml'), false);
    assert.equal(mediaTypes.isInlineSafe('text/html'), false);
    assert.equal(mediaTypes.hasSignature('image/png'), true);
    assert.equal(mediaTypes.hasSignature('text/csv'), false);
  });
});
