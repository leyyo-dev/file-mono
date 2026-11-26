import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import * as chunked from '@leyyo/file-chunked';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[file-t22] hold every error class and every value of the literals', () => {
    const errors = Object.entries(chunked)
      .filter(([name, value]) => typeof value === 'function' && name.endsWith('Error'))
      .map(([name]) => name)
      .sort();
    assert.deepEqual(Object.keys(texts['leyyo.file.chunked.error'] ?? {}).sort(), errors);
    assert.deepEqual(
      Object.keys(texts['leyyo.file.chunked.ChunkedUploadState'] ?? {}),
      chunked.ChunkedUploadStateItems,
    );
    assert.deepEqual(
      Object.keys(texts['leyyo.file.chunked.ChunkedFileForm'] ?? {}),
      chunked.ChunkedFileFormItems,
    );
  });
});
