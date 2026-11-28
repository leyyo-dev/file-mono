import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, type DocumentBase } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import {
  ChunkedUploader,
  type ChunkedUploaderOptions,
  type ChunkedUploadRecord,
} from '@leyyo/file-chunked';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import { documentChunkStore } from '@leyyo/file-chunked-document';
import { NodeHttpProvider } from '@leyyo/server-node';

afterAll(() => {
  documents.$testReset();
});

let count = 0;

/** A new memory document store, open. */
const memory = async (): Promise<DocumentBase> => {
  count++;
  const store = DocumentMemory.create(`chunked-${String(count)}`)
    .configure({})
    .attach();
  await store.connect();
  return store;
};

const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

// The memory store runs always; the files go to temp files (no bucket).
chunkedUploadSuite('document store on memory', {
  server,
  uploader: async (name: string, options: ChunkedUploaderOptions) =>
    ChunkedUploader.create(name)
      .store(documentChunkStore(await memory(), { shouldCreateCollections: true }))
      .options(options)
      .attach(),
});

chunkStoreSuite('document store on memory', {
  store: async () => documentChunkStore(await memory(), { shouldCreateCollections: true }),
});

/** A new upload record of `lengthBytes`, uploading. */
const recordOf = (id: string, lengthBytes: number): ChunkedUploadRecord => ({
  id,
  uploader: 'main',
  route: 'Files.upload',
  callerKey: 'u-1',
  lengthBytes,
  offsetBytes: 0,
  metadata: { filename: 'a.txt', 'odd.key$': 'x' },
  state: 'uploading',
  createdAtMs: 1000,
  expiresAtMs: 2000,
});

/** A chunk write. */
const writeOf = (startBytes: number, text: string) => {
  const bytes = new TextEncoder().encode(text);
  return {
    startBytes,
    bytes,
    digest: createHash('sha256').update(bytes).digest('hex'),
    expiresAtMs: 3000,
  };
};

/** The chunks of an upload as one text. */
const textOf = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  let text = '';
  for await (const chunk of chunks) {
    text += new TextDecoder().decode(chunk);
  }
  return text;
};

describe('document store', () => {
  test("[file-t134] of two appends at one offset one wins; the chunks are the winner's, the loser's document is gone", async () => {
    const store = documentChunkStore(await memory(), { shouldCreateCollections: true });
    await store.open();
    await store.create(recordOf('up-1', 8));
    const won = await Promise.all([
      store.append('up-1', writeOf(0, 'aaaa')),
      store.append('up-1', writeOf(0, 'bbbb')),
    ]);
    assert.equal(won.filter(Boolean).length, 1);
    const winner = won[0] ? 'aaaa' : 'bbbb';
    assert.equal(await store.append('up-1', writeOf(0, 'cccc')), false);
    assert.equal(await store.append('up-1', writeOf(4, 'dddd')), true);
    assert.equal(await textOf(store.chunks('up-1')), `${winner}dddd`);
    testMatch.like(await store.find('up-1'), {
      offsetBytes: 8,
      lastStartBytes: 4,
      metadata: { filename: 'a.txt', 'odd.key$': 'x' },
    });
    const db = documents.list().at(-1);
    assert.ok(db !== undefined);
    assert.equal(await db.collection('chunked_upload_parts').count(), 2);
    // Claim, finish with an answer: the chunks go, the answer stays.
    assert.equal(await store.claim('up-1', 1000, 5000), true);
    assert.equal(await store.claim('up-1', 1000, 5000), false);
    await store.finish('up-1', 9000, { status: 204, headers: { 'Upload-Offset': '8' } });
    testMatch.like(await store.find('up-1'), {
      state: 'done',
      expiresAtMs: 9000,
      answer: { status: 204, headers: { 'Upload-Offset': '8' } },
    });
    assert.equal(await db.collection('chunked_upload_parts').count(), 0);
  });

  test('[file-t135] counts the active uploads of a caller, lists the expired ones and removes an upload with its chunks', async () => {
    const store = documentChunkStore(await memory(), { shouldCreateCollections: true });
    await store.open();
    await store.create(recordOf('up-a', 4));
    await store.create({ ...recordOf('up-b', 4), expiresAtMs: 1500 });
    await store.create({ ...recordOf('up-c', 4), callerKey: 'u-2' });
    assert.equal(await store.countActive('u-1', 1000), 2);
    assert.equal(await store.countActive('u-1', 1600), 1);
    assert.deepEqual(await store.expired(1600, 10), ['up-b']);
    assert.equal(await store.append('up-a', writeOf(0, 'ab')), true);
    await store.remove('up-a');
    await store.remove('up-a');
    assert.equal(await store.find('up-a'), undefined);
    assert.equal(await textOf(store.chunks('up-a')), '');
    // A claim gives back: uploading again, the chunks kept.
    assert.equal(await store.append('up-c', writeOf(0, 'abcd')), true);
    assert.equal(await store.claim('up-c', 1000, 5000), true);
    await store.release('up-c');
    testMatch.like(await store.find('up-c'), { state: 'uploading', claimedUntilMs: undefined });
    assert.equal(await textOf(store.chunks('up-c')), 'abcd');
  });

  test("[file-t136] the chunk size fits the store's largest document as base64; a wrong store or size is a developer error", async () => {
    const db = await memory();
    assert.equal(documentChunkStore(db).maxChunkBytes, 12_579_840);
    assert.equal(documentChunkStore(db, { maxChunkBytes: 65_536 }).maxChunkBytes, 65_536);
    assert.equal(documentChunkStore(db).name, `document:${db.name}`);
    assert.equal(
      testTool.codeOf(() => documentChunkStore(db, { maxChunkBytes: 0 })),
      'leyyo.file.chunked.document.invalid-chunk-size',
    );
    testMatch.like(await testTool.rejectionOf(documentChunkStore('nowhere').open()), {
      code: 'leyyo.file.chunked.document.not-found',
    });
    testMatch.like(
      await testTool.rejectionOf(documentChunkStore({} as unknown as DocumentBase).open()),
      { code: 'leyyo.file.chunked.document.wrong-kind' },
    );
  });
});
