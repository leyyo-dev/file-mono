import { afterAll } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { entityStores } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { recordsChunkStore } from '@leyyo/file-chunked-records';
import { chunkedUploadSuite } from '@leyyo/file-testing';
import { NodeHttpProvider } from '@leyyo/server-node';

// The shared suite over HTTP on the memory entity store; one entity store per uploader.
let count = 0;

afterAll(async () => {
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
  entityStores.$testReset();
});

const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

/** An uploader on the records of a new memory entity store; `main` takes a bucket when asked. */
const uploaderOn =
  (hasBucket: boolean) =>
  async (name: string, options: ChunkedUploaderOptions): Promise<ChunkedUploader> => {
    count++;
    const entity = MemoryEntityStore.create(`chunked-${String(count)}`).attach();
    await entity.connect();
    const setup = ChunkedUploader.create(name)
      .store(recordsChunkStore({ store: entity.name, shouldCreateCollections: true }))
      .options(options);
    if (name === 'main' && hasBucket) {
      const bucket = BucketMemory.create(`chunked-records-${String(count)}`)
        .configure({})
        .attach();
      await bucket.connect();
      setup.target(bucket);
    }
    return setup.attach();
  };

// The files go to temp files (no bucket).
chunkedUploadSuite('records store on memory', { server, uploader: uploaderOn(false) });

// The finished files in a memory bucket, whose multipart uploads take native parts.
chunkedUploadSuite('records store on memory, memory bucket', {
  server,
  uploader: uploaderOn(true),
});
