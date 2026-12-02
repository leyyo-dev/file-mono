import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[bucket-t247] hold the message and every variant of each validator, and nothing else', () => {
    assert.deepEqual(Object.keys(texts), ['leyyo.file.upload.error']);
    assert.deepEqual(Object.keys(texts['leyyo.file.upload.error'] ?? {}).sort(), [
      'ImageDimensions',
      'ImageDimensions#height',
      'ImageDimensions#max-height',
      'ImageDimensions#max-pixels',
      'ImageDimensions#max-width',
      'ImageDimensions#min-height',
      'ImageDimensions#min-width',
      'ImageDimensions#ratio',
      'ImageDimensions#width',
      'IsFileName',
      'MediaTypeIn',
      'MediaTypeIn#banned',
      'MediaTypeIn#invalid',
    ]);
  });
});
