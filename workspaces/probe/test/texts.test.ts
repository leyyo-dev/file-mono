import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import * as probe from '@leyyo/file-probe';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[file-t151] hold every error class', () => {
    const errors = Object.entries(probe)
      .filter(([name, value]) => typeof value === 'function' && name.endsWith('Error'))
      .map(([name]) => name)
      .sort();
    assert.deepEqual(Object.keys(texts), ['leyyo.file.probe.error']);
    assert.deepEqual(Object.keys(texts['leyyo.file.probe.error'] ?? {}).sort(), errors);
  });
});
