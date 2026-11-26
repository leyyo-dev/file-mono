import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import * as file from '@leyyo/file';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[file-t56] hold every error class and every value of the literals', () => {
    const errors = Object.entries(file)
      .filter(([name, value]) => typeof value === 'function' && name.endsWith('Error'))
      .map(([name]) => name)
      .sort();
    assert.deepEqual(Object.keys(texts['leyyo.file.error'] ?? {}).sort(), errors);
    assert.deepEqual(Object.keys(texts['leyyo.file.FileState'] ?? {}), file.FileStateItems);
  });
});
