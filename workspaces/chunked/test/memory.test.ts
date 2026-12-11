import { afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buckets, type BucketBase } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { BucketFs } from '@leyyo/bucket-fs';
import { chunkStores, ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import { NodeHttpProvider } from '@leyyo/server-node';

const roots: string[] = [];

afterAll(async () => {
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
  for (const root of roots) {
    await rm(root, { recursive: true, force: true });
  }
});

/** The server of the suite. */
const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

/** An uploader on a memory store; `main` takes the target the case gives. */
const uploaderOn =
  (target?: () => Promise<BucketBase>) =>
  async (name: string, options: ChunkedUploaderOptions): Promise<ChunkedUploader> => {
    chunkStores.attachMemory(name);
    const setup = ChunkedUploader.create(name).store(name).options(options);
    if (name === 'main' && target !== undefined) {
      setup.target(await target());
    }
    return setup.attach();
  };

// The memory store, the finished files in a memory bucket.
chunkedUploadSuite('memory store, memory bucket', {
  server,
  uploader: uploaderOn(async () => {
    const bucket = BucketMemory.create('chunked-memory').configure({}).attach();
    await bucket.connect();
    return bucket;
  }),
});

// The memory store, the finished files in a bucket on the file system.
chunkedUploadSuite('memory store, file-system bucket', {
  server,
  uploader: uploaderOn(async () => {
    const root = await mkdtemp(join(tmpdir(), 'leyyo-chunked-fs-'));
    roots.push(root);
    const bucket = BucketFs.create('chunked-fs')
      .configure({ name: 'files', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    return bucket;
  }),
});

// The memory store without a target bucket: the default route hands over a temp file.
chunkedUploadSuite('memory store, no bucket', { server, uploader: uploaderOn() });

chunkStoreSuite('memory store', { store: () => Promise.resolve(memoryChunkStore()) });
