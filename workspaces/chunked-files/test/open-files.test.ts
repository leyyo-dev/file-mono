import { afterAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filesStoreOf } from './files-store.ts';

vi.mock('node:fs/promises', { spy: true });

const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('the files a store opens', () => {
  test('[file-t309] the records are read a bounded number at a time, whatever the number of uploads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'leyyo-open-files-'));
    roots.push(root);
    const store = filesStoreOf({ folder: root });
    await store.open();
    const now = Date.now();
    const total = 200;
    for (let index = 0; index < total; index++) {
      await store.create({
        id: `open-${String(index)}`,
        uploader: 'main',
        route: 'Files.upload',
        callerKey: 'u-1',
        lengthBytes: 5,
        offsetBytes: 0,
        metadata: {},
        state: 'uploading',
        createdAtMs: now,
        expiresAtMs: now + 60_000,
      });
    }
    const { readFile: real } = await vi.importActual<{ readFile: typeof readFile }>(
      'node:fs/promises',
    );
    const reads = { now: 0, most: 0, total: 0 };
    vi.mocked(readFile).mockImplementation(async (...args: Parameters<typeof real>) => {
      reads.total++;
      reads.now++;
      reads.most = Math.max(reads.most, reads.now);
      try {
        return await real(...args);
      } finally {
        reads.now--;
      }
    });
    assert.equal(await store.countActive('u-1', now), total);
    assert.equal(reads.total, total);
    assert.ok(reads.most <= 32, String(reads.most));
  });
});
