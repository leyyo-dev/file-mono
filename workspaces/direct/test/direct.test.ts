import { afterEach, beforeEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, DeveloperError, Field, logger, Output, provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketFs, type BucketFsOptions } from '@leyyo/bucket-fs';
import { fileHooks, type FileLookup } from '@leyyo/file';
import { fileProber } from '@leyyo/file-probe';
import { FileHookMemory } from '@leyyo/file/testing';
import {
  DirectUpload,
  directUploads,
  type DirectFile,
  type DirectUploadLink,
} from '@leyyo/file-direct';
import { IsFileName, MediaTypeIn } from '@leyyo/file-upload';
import { Controller, HTTP_REQUEST, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

/** A PNG of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const SECRET = 'a-secret-of-the-links-at-least-32-characters';

class ImageStart {
  @Field('string')
  @IsFileName()
  name!: string;
  @Field('string')
  @MediaTypeIn({ allow: ['image/png'] })
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
}

class ImageContent {
  @Field('string')
  @MediaTypeIn({ allow: ['image/png'] })
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
}

/** What the handlers got. */
const seen: { file?: DirectFile } = {};

@Controller({ path: '/covers' })
class CoverController {
  @DirectUpload({
    bucket: 'uploads',
    hook: 'main',
    ruleId: 'covers',
    maxSizeBytes: 1024,
    rules: { declared: ImageStart, content: ImageContent },
    owner: (ctx) => ctx.get(HTTP_REQUEST).headers['user'],
  })
  @Output('unknown')
  uploaded(file: DirectFile): Promise<void> {
    seen.file = file;
    return Promise.resolve();
  }

  @DirectUpload({ path: '/plain', bucket: 'uploads', keyOf: (u) => `plain/${u.uploadId}` })
  @Output('unknown')
  plain(file: DirectFile): Promise<{ key: string }> {
    seen.file = file;
    return Promise.resolve({ key: file.key });
  }
}

let base = '';
let root = '';
let hook: FileHookMemory;

beforeEach(async () => {
  config.load({ sources: [testTool.source({})] });
  root = await mkdtemp(join(tmpdir(), 'leyyo-direct-'));
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  hook = FileHookMemory.create().attach();
  const options: BucketFsOptions = {
    name: 'uploads',
    root,
    shouldCreate: true,
    link: { baseUrl: 'http://files.test/uploads', secret: SECRET },
  };
  const bucket = BucketFs.create('uploads').configure(options).attach();
  await bucket.connect();
  httpServer.mount({ controllers: [CoverController] });
  directUploads.check();
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/covers`;
});

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  for (const bucket of buckets.list()) {
    await bucket.close();
  }
  buckets.$testReset();
  fileHooks.$testReset();
  delete seen.file;
  await rm(root, { recursive: true, force: true });
});

/** Asks for a link. */
const sign = (path: string, body: unknown, user = 'u1'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', user },
    body: JSON.stringify(body),
  });

/** What the route serving the file-system bucket does with a put link. */
const put = async (link: DirectUploadLink, bytes: Uint8Array): Promise<void> => {
  const bucket = buckets.get('uploads');
  assert.ok(bucket instanceof BucketFs);
  const checked = bucket.checkLink(link.url, 'put', bytes.length);
  assert.ok(checked !== undefined, 'the link is valid');
  assert.equal(checked.contentType, link.headers['Content-Type']);
  await bucket.put(checked.key, bytes, { contentType: checked.contentType ?? '' });
};

/** Completes an upload. */
const complete = (path: string, uploadId: string, user = 'u1'): Promise<Response> =>
  fetch(`${base}${path}/${uploadId}/complete`, { method: 'POST', headers: { user } });

describe('@DirectUpload', () => {
  test('[file-t98] signs a put link that binds the media type, then checks the object, moves it under its key and saves it through the hook', async () => {
    const res = await sign('', {
      name: 'cover.png',
      mediaType: 'image/png',
      sizeBytes: PNG.length,
    });
    assert.equal(res.status, 201);
    const link = (await res.json()) as DirectUploadLink;
    testMatch.like(link, { method: 'PUT', headers: { 'Content-Type': 'image/png' } });
    assert.ok(link.url.startsWith('http://files.test/uploads/incoming/'));
    assert.ok(Date.parse(link.expiresAt) > Date.now());
    // The link binds the declared size: a body of another size is refused by the storage.
    const fs = buckets.get('uploads');
    assert.ok(fs instanceof BucketFs);
    assert.equal(fs.checkLink(link.url, 'put', PNG.length + 1), undefined);
    await put(link, PNG);
    const done = await complete('', link.uploadId);
    assert.equal(done.status, 200);
    const lookup = (await done.json()) as FileLookup;
    testMatch.like(lookup, { name: 'cover.png', mimeType: 'image/png', sizeBytes: PNG.length });
    const id = link.uploadId.split('.')[0] ?? '';
    testMatch.like(seen.file, {
      uploadId: id,
      bucket: 'uploads',
      key: `files/${id}`,
      name: 'cover.png',
      mediaType: 'image/png',
      owner: 'u1',
      lookup,
    });
    testMatch.like(hook.calls.at(-1), {
      op: 'save',
      input: {
        ruleId: 'covers',
        idempotencyKey: id,
        location: { bucket: 'uploads', key: `files/${id}` },
      },
    });
    const bucket = buckets.get('uploads');
    assert.deepEqual(Buffer.from(await bucket.read(`files/${id}`)), PNG);
    // Only the marker of the move stays, for a repeat; the lifecycle rule of the prefix removes it.
    const left = (await bucket.list({ prefix: 'incoming/' })).items.map((i) => i.key);
    assert.equal(left.length, 1);
    assert.ok(left[0]?.endsWith(`/${id}.done`));
  });

  test('[file-t99] refuses a declaration that is malformed, too large or against the rules, before a link', async () => {
    const statusOf = async (body: unknown): Promise<number> => {
      const res = await sign('', body);
      await res.arrayBuffer();
      return res.status;
    };
    assert.equal(await statusOf({ name: 'a.png', mediaType: 'image/png' }), 400);
    assert.equal(await statusOf({ name: 'a.png', mediaType: 'png', sizeBytes: 3 }), 400);
    assert.equal(await statusOf({ name: '../', mediaType: 'image/png', sizeBytes: 3 }), 400);
    assert.equal(await statusOf({ name: 'a.png', mediaType: 'image/png', sizeBytes: 4096 }), 413);
    assert.equal(await statusOf({ name: 'a.gif', mediaType: 'image/gif', sizeBytes: 3 }), 422);
    assert.equal((await buckets.get('uploads').list({})).items.length, 0);
  });

  test('[file-t100] hides an upload from another caller, and answers a repeated completion with the same file', async () => {
    const link = (await (
      await sign('', { name: 'c.png', mediaType: 'image/png', sizeBytes: PNG.length })
    ).json()) as DirectUploadLink;
    await put(link, PNG);
    const other = await complete('', link.uploadId, 'u2');
    assert.equal(other.status, 404);
    await other.arrayBuffer();
    const forged = await complete('', 'not-an-id');
    assert.equal(forged.status, 404);
    await forged.arrayBuffer();
    const first = (await (await complete('', link.uploadId)).json()) as FileLookup;
    const again = (await (await complete('', link.uploadId)).json()) as FileLookup;
    assert.equal(again.id, first.id);
    assert.equal(hook.ids.length, 1);
  });

  test('[file-t101] deletes an object whose content breaks the rules or whose type the link did not bind, and keeps a route without a hook to the key', async () => {
    const link = (await (
      await sign('', { name: 'c.png', mediaType: 'image/png', sizeBytes: 10 })
    ).json()) as DirectUploadLink;
    await put(link, Buffer.from('not an png'));
    const refused = await complete('', link.uploadId);
    assert.equal(refused.status, 422);
    await refused.arrayBuffer();
    const bucket = buckets.get('uploads');
    assert.equal((await bucket.list({})).items.length, 0);
    assert.equal(hook.ids.length, 0);
    // A route without a hook answers what its handler returns.
    const plain = (await (
      await sign('/plain', { name: 'notes.txt', mediaType: 'text/plain', sizeBytes: 5 })
    ).json()) as DirectUploadLink;
    await put(plain, Buffer.from('hello'));
    const done = await complete('/plain', plain.uploadId);
    assert.equal(done.status, 200);
    const id = plain.uploadId.split('.')[0] ?? '';
    assert.deepEqual(await done.json(), { key: `plain/${id}` });
    assert.equal(seen.file?.lookup, undefined);
    assert.equal(seen.file?.owner, undefined);
  });

  test('[file-t152] refuses an HTML body sent under a link bound to PNG, and stores nothing under the key', async () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const link = (await (
      await sign('/plain', { name: 'a.png', mediaType: 'image/png', sizeBytes: html.length })
    ).json()) as DirectUploadLink;
    await put(link, html);
    const refused = await complete('/plain', link.uploadId);
    assert.equal(refused.status, 422);
    testMatch.like(await refused.json(), {
      name: 'leyyo.file.probe.FileTypeMismatchError',
      params: { declared: 'image/png', detected: 'application/octet-stream' },
    });
    assert.equal((await buckets.get('uploads').list({})).items.length, 0);
    assert.equal(seen.file, undefined);
  });

  test('[file-t153] answers a repeated completion only to the caller whose upload it was', async () => {
    const link = (await (
      await sign('', { name: 'c.png', mediaType: 'image/png', sizeBytes: PNG.length })
    ).json()) as DirectUploadLink;
    await put(link, PNG);
    const first = await complete('', link.uploadId);
    assert.equal(first.status, 200);
    await first.arrayBuffer();
    // Another caller knows the id: the object of its key exists, the marker of the move does not
    const other = await complete('', link.uploadId, 'u2');
    assert.equal(other.status, 404);
    await other.arrayBuffer();
    const again = await complete('', link.uploadId);
    assert.equal(again.status, 200);
    await again.arrayBuffer();
    assert.equal(hook.ids.length, 1);
    assert.equal(hook.calls.filter((i) => i.op === 'save').length, 2);
  });

  test('[file-t154] moves the checked bytes, not what the link wrote while the checks ran', async () => {
    const link = (await (
      await sign('', { name: 'c.png', mediaType: 'image/png', sizeBytes: PNG.length })
    ).json()) as DirectUploadLink;
    await put(link, PNG);
    // The link is still valid: an HTML body of the same size lands while the content rules run
    const html = Buffer.from('<html>'.padEnd(PNG.length, ' '));
    const original = fileProber.check.bind(fileProber);
    const swapped = { count: 0 };
    Object.defineProperty(fileProber, 'check', {
      configurable: true,
      value: async (...args: Parameters<typeof fileProber.check>): Promise<unknown> => {
        await put(link, html);
        swapped.count++;
        return original(...args);
      },
    });
    onTestFinished(() => {
      delete (fileProber as { check?: unknown }).check;
    });
    const done = await complete('', link.uploadId);
    assert.equal(done.status, 200);
    await done.arrayBuffer();
    assert.equal(swapped.count, 1);
    const id = link.uploadId.split('.')[0] ?? '';
    const bucket = buckets.get('uploads');
    assert.deepEqual(Buffer.from(await bucket.read(`files/${id}`)), PNG);
    testMatch.like(await bucket.stat(`files/${id}`), { contentType: 'image/png' });
    // Neither the swapped object nor the checked copy stays
    const left = (await bucket.list({ prefix: 'incoming/' })).items.map((i) => i.key);
    assert.deepEqual(left.length, 1);
    assert.ok(left[0]?.endsWith('.done'));
  });

  test('[file-t170] never overwrites a file already under the key: the completion is 409 and the file stays', async () => {
    const link = (await (
      await sign('/plain', { name: 'c.png', mediaType: 'image/png', sizeBytes: PNG.length })
    ).json()) as DirectUploadLink;
    const id = link.uploadId.split('.')[0] ?? '';
    const bucket = buckets.get('uploads');
    const before = Buffer.from('a file that was there first');
    await bucket.put(`plain/${id}`, before, { contentType: 'text/plain' });
    await put(link, PNG);
    const done = await complete('/plain', link.uploadId);
    assert.equal(done.status, 409);
    testMatch.like(await done.json(), { name: 'leyyo.file.direct.DirectUploadKeyTakenError' });
    assert.deepEqual(Buffer.from(await bucket.read(`plain/${id}`)), before);
    testMatch.like(await bucket.stat(`plain/${id}`), { contentType: 'text/plain' });
    // A repeat claims nothing either: no marker was left behind.
    const again = await complete('/plain', link.uploadId);
    assert.equal(again.status, 409);
    await again.arrayBuffer();
  });

  test('[file-t103] stops the start when a route uploads to a bucket that signs no links', async () => {
    await buckets.get('uploads').close();
    buckets.$testReset();
    const plain = BucketFs.create('uploads')
      .configure({ name: 'plain', root, shouldCreate: true })
      .attach();
    await plain.connect();
    assert.throws(
      () => {
        directUploads.check();
      },
      (e: unknown) => e instanceof DeveloperError && e.message.includes('signs no links'),
    );
  });

  test('[file-t282] a route of a class loaded after the start is checked at its first call: a bucket that signs no links is refused with leyyo.file.direct.no-links', async () => {
    const plain = BucketFs.create('plain')
      .configure({ name: 'plain', root, shouldCreate: true })
      .attach();
    await plain.connect();
    await httpServer.close();
    httpServer.$testReset();
    provider.$testClear('http-server');
    // Loaded after `check`, as the class of a `@Lazy()` controller is.
    @Controller({ path: '/late' })
    class LateController {
      @DirectUpload({ bucket: 'plain' })
      @Output('unknown')
      uploaded(file: DirectFile): Promise<{ key: string }> {
        return Promise.resolve({ key: file.key });
      }
    }
    const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
    httpServer.mount({ controllers: [LateController] });
    const address = await server.listen();
    base = `http://127.0.0.1:${String(address.port)}/late`;
    const lines = logger.$testCapture();
    const res = await sign('', { name: 'c.png', mediaType: 'image/png', sizeBytes: PNG.length });
    await res.arrayBuffer();
    assert.equal(res.status, 500);
    assert.ok(lines.some((l) => JSON.stringify(l).includes('leyyo.file.direct.no-links')));
    // The one of a later ready hook is refused at verify.
    assert.equal(
      testTool.codeOf(() => {
        directUploads.checkLate();
      }),
      'leyyo.file.direct.no-links',
    );
  });
});
