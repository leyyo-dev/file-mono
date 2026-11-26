import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import * as direct from '@leyyo/file-direct';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[file-t104] hold every error class', () => {
    const errors = Object.entries(direct)
      .filter(([name, value]) => typeof value === 'function' && name.endsWith('Error'))
      .map(([name]) => name)
      .sort();
    assert.deepEqual(Object.keys(texts['leyyo.file.direct.error'] ?? {}).sort(), errors);
  });
});
