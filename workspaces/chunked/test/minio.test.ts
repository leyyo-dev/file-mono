import { afterAll, describe } from 'vitest';
import { randomBytes } from 'node:crypto';
import { testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMinio } from '@leyyo/bucket-minio';
import { chunkStores, ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { chunkedUploadSuite } from '@leyyo/file-testing';
import { NodeHttpProvider } from '@leyyo/server-node';
import { vitestKit } from '@leyyo/test/vitest';

// MinIO of the leyyo catalog (ly-minio, S3-compatible) runs when BUCKET_MINIO_ENDPOINT is
// set, with the other keys of the driver (dsr.7.1); the objects go under a prefix of their own.
const env = testTool.envOf('BUCKET_MINIO');

afterAll(async () => {
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
});

describe.skipIf(env['endpoint'] === undefined)('on ly-minio', () => {
  vitestKit.useRealRun({
    package: '@leyyo/file-chunked',
    target: 'MinIO RELEASE.2026-08-04T00-00-00Z (pgsty/minio:RELEASE.2026-08-04T00-00-00Z)',
    kind: 'container',
  });
  chunkedUploadSuite('memory store, minio bucket', {
    server: () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach(),
    uploader: async (name: string, options: ChunkedUploaderOptions): Promise<ChunkedUploader> => {
      chunkStores.attachMemory(name);
      const setup = ChunkedUploader.create(name).store(name).options(options);
      if (name === 'main') {
        const bucket = BucketMinio.create('chunked-minio')
          .configure({
            name: env['name'] ?? 'leyyo-test',
            prefix: `chunked-test/${randomBytes(6).toString('hex')}`,
            shouldCreate: true,
            endpoint: env['endpoint'],
            region: env['region'] ?? 'us-east-1',
            accessKeyId: env['accessKeyId'],
            secretAccessKey: env['secretAccessKey'],
          })
          .attach();
        await bucket.connect();
        setup.target(bucket);
      }
      return setup.attach();
    },
  });
});
