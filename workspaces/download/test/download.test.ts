import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { config, provider, runtimeInfo } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { Get } from '@leyyo/common-http';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { fileHooks, FileHookSetup, type FileContent, type FileLookup } from '@leyyo/file';
import { FileHookMemory } from '@leyyo/file/testing';
import { FileDownload } from '@leyyo/file-download';
import { zipReader } from '@leyyo/file-download/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

/** A PNG of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const TEXT = Buffer.from('0123456789abcdefghij');

/** What the next call of a route answers. */
const next: { result?: unknown } = {};

/** A hook whose lookups carry a signed HTTPS link, as a file service gives them. */
class LinkHook extends FileHookMemory {
  static createLinked(): FileHookSetup<LinkHook> {
    return new FileHookSetup('links', (n) => new LinkHook(n));
  }

  override async lookups(ids: readonly string[]): Promise<FileLookup[]> {
    return (await super.lookups(ids)).map((p) => ({
      ...p,
      url: `https://cdn.example.com/${p.id}`,
    }));
  }
}

/** A hook whose content comes slowly and tells when its reader stopped. */
class SlowHook extends FileHookMemory {
  static isStopped = false;

  static createSlow(): FileHookSetup<SlowHook> {
    return new FileHookSetup('slow', (n) => new SlowHook(n));
  }

  override content(): Promise<FileContent> {
    async function* slow(): AsyncGenerator<Uint8Array> {
      try {
        for (let index = 0; index < 1000; index++) {
          yield Buffer.alloc(65_536, 1);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        SlowHook.isStopped = true;
      }
    }
    return Promise.resolve(slow());
  }
}

@Controller({ path: '/files' })
class DownloadController {
  @Get('/plain')
  @FileDownload({ mode: 'stream' })
  plain(): unknown {
    return next.result;
  }

  @Get('/named')
  @FileDownload({ mode: 'stream', fileName: (r: { no?: string }) => r.no && `invoice-${r.no}` })
  named(): unknown {
    return next.result;
  }

  @Get('/linked')
  @FileDownload({ hook: 'links' })
  linked(): unknown {
    return next.result;
  }

  @Get('/linked-stream')
  @FileDownload({ hook: 'links', mode: 'stream', disposition: 'attachment' })
  linkedStream(): unknown {
    return next.result;
  }

  @Get('/keys')
  @FileDownload({ bucket: 'files' })
  keys(): unknown {
    return next.result;
  }

  @Get('/checked')
  @FileDownload({ mode: 'stream', checkContent: true })
  checked(): unknown {
    return next.result;
  }

  @Get('/slow')
  @FileDownload({ hook: 'slow', mode: 'stream' })
  slow(): unknown {
    return next.result;
  }

  @Get('/photos')
  @FileDownload({ fileName: 'photos', bucket: 'files' })
  photos(): unknown {
    return next.result;
  }
}

let base = '';
let hook: FileHookMemory;

beforeEach(async () => {
  config.load({ sources: [testTool.source({})] });
  runtimeInfo.use({ name: '@acme/orders-api' });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  hook = FileHookMemory.create().attach();
  const bucket = BucketMemory.create('files').configure({}).attach();
  await bucket.connect();
  httpServer.mount({ controllers: [DownloadController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/files`;
});

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  runtimeInfo.$testReset();
  fileHooks.$testReset();
  buckets.$testReset();
  delete next.result;
  SlowHook.isStopped = false;
});

/** Saves a file in the memory hook; its lookup. */
const save = (bytes: Uint8Array, name: string, mimeType: string, on = hook): Promise<FileLookup> =>
  on.save(Readable.from([bytes]), { name, mimeType });

describe('@FileDownload over HTTP', () => {
  test('[file-t79] streams a file of the hook with its headers: type, inline for a PNG, nosniff, tag, length, ranges', async () => {
    const lookup = await save(PNG, 'dot.png', 'image/png');
    next.result = { id: lookup.id };
    const res = await fetch(`${base}/plain`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('content-disposition'), 'inline; filename=dot.png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-length'), String(PNG.length));
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    assert.match(res.headers.get('etag') ?? '', /^"[\w-]{27}"$/);
  });

  test('[file-t80] answers a range with 206, one outside with 416, a known tag with 304 and a changed one in full', async () => {
    const lookup = await save(TEXT, 'a.txt', 'text/plain');
    next.result = lookup;
    const part = await fetch(`${base}/plain`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), '2345');
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/20');
    assert.equal(part.headers.get('content-length'), '4');
    const tail = await fetch(`${base}/plain`, { headers: { Range: 'bytes=-3' } });
    assert.equal(await tail.text(), 'hij');
    const outside = await fetch(`${base}/plain`, { headers: { Range: 'bytes=20-' } });
    assert.equal(outside.status, 416);
    assert.equal(outside.headers.get('content-range'), 'bytes */20');
    await outside.body?.cancel();
    const etag = part.headers.get('etag') ?? '';
    const same = await fetch(`${base}/plain`, { headers: { 'If-None-Match': etag } });
    assert.equal(same.status, 304);
    assert.equal(await same.text(), '');
    assert.equal(same.headers.get('etag'), etag);
    const changed = await fetch(`${base}/plain`, {
      headers: { Range: 'bytes=0-1', 'If-Range': '"other"' },
    });
    assert.equal(changed.status, 200);
    assert.equal(await changed.text(), TEXT.toString());
    // HEAD sends the head only.
    const head = await fetch(`${base}/plain`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '20');
  });

  test("[file-t81] names the file: the decorator's, the handler's, the lookup's, else the service and the time; text is an attachment", async () => {
    const lookup = await save(TEXT, 'notes.txt', 'text/plain');
    const nameOf = async (path: string, result: unknown): Promise<string | null> => {
      next.result = result;
      const res = await fetch(`${base}${path}`);
      await res.arrayBuffer();
      return res.headers.get('content-disposition');
    };
    assert.equal(
      await nameOf('/named', { id: lookup.id, no: '42', name: 'other.txt' }),
      'attachment; filename=invoice-42.txt',
    );
    assert.equal(
      await nameOf('/named', { id: lookup.id, name: 'Rapor ğ.pdf' }),
      'attachment; filename="Rapor ?.txt"; filename*=UTF-8\'\'Rapor%20%C4%9F.txt',
    );
    assert.equal(await nameOf('/plain', { id: lookup.id }), 'attachment; filename=notes.txt');
    const nameless = await save(TEXT, '', 'text/plain');
    assert.match(
      (await nameOf('/plain', { id: nameless.id })) ?? '',
      /^attachment; filename=orders-api-\d{8}-\d{6}\.txt$/,
    );
  });

  test('[file-t82] answers a lookup with a signed link by a redirect, or streams it as an attachment with mode stream', async () => {
    const links = LinkHook.createLinked().attach();
    const lookup = await save(PNG, 'dot.png', 'image/png', links);
    next.result = { id: lookup.id };
    const moved = await fetch(`${base}/linked`, { redirect: 'manual' });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get('location'), `https://cdn.example.com/${lookup.id}`);
    assert.equal(await moved.text(), '');
    const streamed = await fetch(`${base}/linked-stream`);
    assert.equal(streamed.status, 200);
    assert.deepEqual(Buffer.from(await streamed.arrayBuffer()), PNG);
    assert.equal(streamed.headers.get('content-disposition'), 'attachment; filename=dot.png');
  });

  test('[file-t83] streams a key of a bucket with its tag and ranges; a missing file is 404', async () => {
    await buckets.get('files').put('docs/a.txt', TEXT, { contentType: 'text/plain' });
    next.result = { key: 'docs/a.txt', name: 'a.txt' };
    const res = await fetch(`${base}/keys`, { headers: { Range: 'bytes=10-' } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), 'abcdefghij');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename=a.txt');
    assert.ok((res.headers.get('etag') ?? '').startsWith('"'));
    next.result = 'docs/none.txt';
    const missing = await fetch(`${base}/keys`);
    assert.equal(missing.status, 404);
    assert.equal(
      ((await missing.json()) as { name?: string }).name,
      'leyyo.file.download.DownloadNotFoundError',
    );
    next.result = { id: 'gone' };
    assert.equal((await fetch(`${base}/plain`)).status, 404);
  });

  test('[file-t84] sends a list as one zip, streamed, with unique names and every file whole', async () => {
    const one = await save(PNG, 'dot.png', 'image/png');
    const two = await save(TEXT, 'dot.png', 'image/png');
    await buckets.get('files').put('k/report', TEXT, { contentType: 'application/pdf' });
    next.result = [{ id: one.id }, { id: two.id }, { key: 'k/report', name: 'report' }];
    const zip = await fetch(`${base}/photos`);
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    assert.equal(zip.headers.get('content-disposition'), 'attachment; filename=photos.zip');
    assert.equal(zip.headers.get('cache-control'), 'private, no-store');
    const entries = zipReader.read(new Uint8Array(await zip.arrayBuffer()));
    assert.deepEqual(
      entries.map((e) => e.name),
      ['dot.png', 'dot (2).png', 'report.pdf'],
    );
    assert.deepEqual(Buffer.from(entries[0]?.bytes ?? []), PNG);
    assert.deepEqual(Buffer.from(entries[1]?.bytes ?? []), TEXT);
    assert.deepEqual(Buffer.from(entries[2]?.bytes ?? []), TEXT);
    // A file missing from the list fails before the first byte.
    next.result = [{ id: one.id }, 'k/none'];
    const missing = await fetch(`${base}/photos`);
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
  });

  test('[file-t85] stops reading the file when the client goes away', async () => {
    const slow = SlowHook.createSlow().attach();
    const lookup = await save(TEXT, 'big.bin', 'application/octet-stream', slow);
    next.result = { id: lookup.id };
    const abort = new AbortController();
    const res = await fetch(`${base}/slow`, { signal: abort.signal });
    const reader = res.body?.getReader();
    await reader?.read();
    abort.abort();
    for (let waited = 0; !SlowHook.isStopped && waited < 2000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(SlowHook.isStopped, true);
  });

  test('[file-t86] refuses a file whose first bytes are not of its stored type with checkContent', async () => {
    const real = await save(PNG, 'dot.png', 'image/png');
    next.result = { id: real.id };
    const ok = await fetch(`${base}/checked`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(ok.status, 206);
    await ok.arrayBuffer();
    const fake = await save(Buffer.from('<html><script>x()</script></html>'), 'x.png', 'image/png');
    next.result = { id: fake.id };
    const refused = await fetch(`${base}/checked`);
    assert.equal(refused.status, 409);
    assert.equal(
      ((await refused.json()) as { name?: string }).name,
      'leyyo.file.download.DownloadContentMismatchError',
    );
  });
});
