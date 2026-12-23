import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { config, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMinio } from '@leyyo/bucket-minio';
import { DirectUpload, type DirectFile, type DirectUploadLink } from '@leyyo/file-direct';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { vitestKit } from '@leyyo/test/vitest';

// MinIO of the leyyo catalog (ly-minio) runs when BUCKET_MINIO_ENDPOINT is set, with the other
// keys of the driver; the objects go under a prefix of their own.
const env = testTool.envOf('BUCKET_MINIO');

/** A PNG of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

@Controller({ path: '/covers' })
class CoverController {
  @DirectUpload({ bucket: 'direct-minio' })
  @Output('unknown')
  uploaded(file: DirectFile): Promise<{ key: string; mediaType: string }> {
    return Promise.resolve({ key: file.key, mediaType: file.mediaType });
  }
}

let base = '';

beforeAll(async () => {
  if (env['endpoint'] === undefined) {
    return;
  }
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  const bucket = BucketMinio.create('direct-minio')
    .configure({
      name: env['name'] ?? 'leyyo-test',
      prefix: `direct-test/${randomBytes(6).toString('hex')}`,
      shouldCreate: true,
      endpoint: env['endpoint'],
      region: env['region'] ?? 'us-east-1',
      accessKeyId: env['accessKeyId'],
      secretAccessKey: env['secretAccessKey'],
    })
    .attach();
  await bucket.connect();
  httpServer.mount({ controllers: [CoverController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/covers`;
});

afterEach(() => undefined);

afterAll(async () => {
  if (env['endpoint'] === undefined) {
    return;
  }
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
});

describe.skipIf(env['endpoint'] === undefined)('on ly-minio', () => {
  vitestKit.useRealRun({
    package: '@leyyo/file-direct',
    target: 'MinIO RELEASE.2026-08-04T00-00-00Z (pgsty/minio:RELEASE.2026-08-04T00-00-00Z)',
    kind: 'container',
  });
  test('[file-t102] the client puts the file to the presigned link of MinIO, which binds its type and size; the completion takes it', async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dot.png', mediaType: 'image/png', sizeBytes: PNG.length }),
    });
    assert.equal(res.status, 201);
    const link = (await res.json()) as DirectUploadLink;
    assert.deepEqual(link.headers, { 'Content-Type': 'image/png' });
    // The link binds the declared size: a body of another size is refused by the storage.
    const longer = await fetch(link.url, {
      method: 'PUT',
      headers: link.headers,
      body: Buffer.concat([PNG, Buffer.from('x')]),
    });
    assert.equal(longer.status, 403);
    await longer.arrayBuffer();
    const sent = await fetch(link.url, { method: 'PUT', headers: link.headers, body: PNG });
    assert.equal(sent.status, 200);
    // Another media type than the link binds is refused by the storage.
    const wrong = await fetch(link.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/html' },
      body: PNG,
    });
    assert.equal(wrong.status, 403);
    await wrong.arrayBuffer();
    const done = await fetch(`${base}/${link.uploadId}/complete`, { method: 'POST' });
    assert.equal(done.status, 200);
    const id = link.uploadId.split('.')[0] ?? '';
    assert.deepEqual(await done.json(), { key: `files/${id}`, mediaType: 'image/png' });
    assert.deepEqual(Buffer.from(await buckets.get('direct-minio').read(`files/${id}`)), PNG);
  });
});
