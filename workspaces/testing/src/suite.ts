import { afterAll, beforeAll, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseError, config, Field, Output, provider, type HandlerContext } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { BucketBase } from '@leyyo/bucket';
import { IsFileName, MediaTypeIn } from '@leyyo/file-upload';
import { Controller, HTTP_REQUEST, httpServer, type HttpServerProvider } from '@leyyo/server';
import {
  ChunkedUpload,
  chunkedUploaders,
  type ChunkedFile,
  type ChunkedUploader,
  type ChunkedUploaderOptions,
} from '@leyyo/file-chunked';

/**
 * What the suite runs on. Only the application attaches (`prv.6.5`), so the test file attaches:
 * the HTTP server, and the uploaders the suite asks for with a new store of the case each.
 */
export interface ChunkedSuiteSetup {
  /**
   * Attaches an HTTP server on a free port of `127.0.0.1`:
   * `() => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach()`.
   */
  readonly server: () => HttpServerProvider;
  /**
   * Attaches an uploader with a new store of the case and the given options. The suite asks for
   * `main`, which takes the target bucket of the case when it has one (without it the default
   * route hands over a temp file), and `limited`, without a target:
   * `chunkStores.attachMemory(name)`, then
   * `ChunkedUploader.create(name).store(name).options(options).attach()`.
   */
  readonly uploader: (name: string, options: ChunkedUploaderOptions) => Promise<ChunkedUploader>;
}

/** The longest a request of the suite waits for its answer: a hang fails the test. */
const REQUEST_MS = 10_000;

/** The size of a chunk in the suite: 64 KiB. */
const CHUNK = 65_536;

/** The size of a chunk of the native parts tests: 1 MiB. */
const BIG_CHUNK = 1_048_576;

/** The parts of a bucket with S3's limits: 5 MiB. */
const PART = 5 * BIG_CHUNK;

/** A PNG of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** The SHA-256 of bytes, hex. */
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** An `Upload-Metadata` value: `key base64value` pairs. */
const metaOf = (values: Readonly<Record<string, string>>): string =>
  Object.entries(values)
    .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
    .join(',');

/** The answer of a completed upload, as the handlers of the suite return it. */
interface Completed {
  readonly form: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly sha256: string;
  readonly name?: string;
  readonly key?: string;
}

/**
 * The shared tests of a store of chunked uploads, over real HTTP (`@leyyo/server-node`) with the
 * tus protocol: creation, chunks, resuming, wrong offsets, repeats, the limits, the rules, the
 * owner, termination, expiry and the completion handed to the handler. Run it once per store and
 * target: `chunkedUploadSuite('postgres', { server, uploader })`, the uploader on a store of `ChunkedRecords`.
 */
export function chunkedUploadSuite(label: string, setup: ChunkedSuiteSetup): void {
  describe(`chunked uploads (${label})`, () => {
    let base = '';
    let bucket: BucketBase | undefined;
    let tempDir = '';
    let main: ChunkedUploader;
    let limited: ChunkedUploader;
    const kept: { file?: ChunkedFile; bytes?: Uint8Array; mode?: number } = {};
    const state = { failNext: false, failBig: false };
    /** The gate of `/slow`: the handler tells it entered, then waits until it is opened. */
    const gate: { entered?: () => void; open?: Promise<void> } = {};

    /** The answer of a completed upload. */
    const answerOf = async (file: ChunkedFile): Promise<Completed> => {
      let bytes: Uint8Array;
      if (file.bytes !== undefined) {
        bytes = file.bytes;
      } else if (file.path !== undefined) {
        bytes = readFileSync(file.path);
        kept.mode = statSync(file.path).mode & 0o777;
      } else if (bucket !== undefined) {
        bytes = await bucket.read(file.key ?? '');
      } else {
        bytes = new Uint8Array(0);
      }
      kept.file = file;
      kept.bytes = bytes;
      return {
        form: file.form,
        sizeBytes: file.sizeBytes,
        mediaType: file.mediaType,
        sha256: sha(bytes),
        ...(file.name === undefined ? {} : { name: file.name }),
        ...(file.key === undefined ? {} : { key: file.key }),
      };
    };

    const ownerOf = (ctx: HandlerContext): string | undefined =>
      ctx.get(HTTP_REQUEST).headers['test-user'];

    beforeAll(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'leyyo-chunked-suite-'));

      class StartImage {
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

      @Controller({ path: '/uploads' })
      class UploadController {
        @ChunkedUpload({
          path: '/files',
          chunkSizeBytes: CHUNK,
          maxSizeBytes: 1_048_576,
          owner: ownerOf,
        })
        @Output('unknown')
        files(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }

        @ChunkedUpload({
          path: '/images',
          chunkSizeBytes: CHUNK,
          rules: { declared: StartImage, content: ImageContent },
          owner: ownerOf,
        })
        @Output('unknown')
        images(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }

        @ChunkedUpload({
          path: '/buffers',
          chunkSizeBytes: CHUNK,
          maxSizeBytes: 1_048_576,
          as: 'buffer',
          owner: ownerOf,
        })
        @Output('unknown')
        buffers(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }

        @ChunkedUpload({ path: '/paths', chunkSizeBytes: CHUNK, as: 'path', owner: ownerOf })
        @Output('unknown')
        async paths(file: ChunkedFile): Promise<Completed> {
          const answer = await answerOf(file);
          if (file.metadata['keep'] === 'yes' && file.moveTo !== undefined) {
            await file.moveTo(join(tempDir, 'kept.bin'));
          }
          return answer;
        }

        @ChunkedUpload({ path: '/flaky', chunkSizeBytes: CHUNK, owner: ownerOf })
        @Output('unknown')
        flaky(file: ChunkedFile): Promise<Completed> {
          if (state.failNext) {
            state.failNext = false;
            return Promise.reject(new BaseError('a broken handler'));
          }
          return answerOf(file);
        }

        /** Waits at the gate, so a call can come while the upload is being completed. */
        @ChunkedUpload({ path: '/slow', chunkSizeBytes: CHUNK, owner: ownerOf })
        @Output('unknown')
        async slow(file: ChunkedFile): Promise<Completed> {
          gate.entered?.();
          await gate.open;
          return answerOf(file);
        }

        /** An answer over CHUNKED_ANSWER_MAX_BYTES: not kept. */
        @ChunkedUpload({ path: '/large', chunkSizeBytes: CHUNK, owner: ownerOf })
        @Output('unknown')
        async large(file: ChunkedFile): Promise<Completed & { readonly padding: string }> {
          return { ...(await answerOf(file)), padding: 'x'.repeat(70_000) };
        }

        /** A route whose answer must not be kept (a credential in it). */
        @ChunkedUpload({
          path: '/unkept',
          chunkSizeBytes: CHUNK,
          owner: ownerOf,
          shouldKeepAnswer: false,
        })
        @Output('unknown')
        unkept(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }

        /** No owner: anyone with the address goes on, as on a route without login. */
        @ChunkedUpload({ path: '/anonymous', chunkSizeBytes: CHUNK, maxSizeBytes: 1_048_576 })
        @Output('unknown')
        anonymous(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }

        /** Large files in 1 MiB chunks: native parts on a bucket with multipart uploads. */
        @ChunkedUpload({
          path: '/big',
          chunkSizeBytes: BIG_CHUNK,
          maxSizeBytes: 64 * BIG_CHUNK,
          owner: ownerOf,
        })
        @Output('unknown')
        big(file: ChunkedFile): Promise<Completed> {
          if (state.failBig) {
            state.failBig = false;
            return Promise.reject(new BaseError('a broken handler'));
          }
          return answerOf(file);
        }

        @ChunkedUpload({
          path: '/limited',
          chunkSizeBytes: CHUNK,
          uploader: 'limited',
          owner: ownerOf,
        })
        @Output('unknown')
        limited(file: ChunkedFile): Promise<Completed> {
          return answerOf(file);
        }
      }

      config.load({ sources: [testTool.source({})] });
      const server = setup.server();
      main = await setup.uploader('main', { tempDir });
      limited = await setup.uploader('limited', { maxActivePerCaller: 2, tempDir });
      await chunkedUploaders.start();
      bucket = main.hasTarget ? main.target : undefined;
      httpServer.mount({ controllers: [UploadController] });
      const address = await server.listen();
      base = `http://127.0.0.1:${String(address.port)}/uploads`;
    });

    afterAll(async () => {
      await httpServer.close();
      httpServer.$testReset();
      provider.$testClear('http-server');
      config.$testReset();
      await chunkedUploaders.stop();
      chunkedUploaders.$testReset();
      await rm(tempDir, { recursive: true, force: true });
    });

    const tus = { 'Tus-Resumable': '1.0.0' };

    /** Creates an upload; the answer and its address. */
    const create = async (
      path: string,
      length: number,
      meta: Readonly<Record<string, string>> = {},
      headers: Readonly<Record<string, string>> = {},
    ): Promise<{ res: Response; url: string }> => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        signal: AbortSignal.timeout(REQUEST_MS),
        headers: {
          ...tus,
          'Upload-Length': String(length),
          ...(Object.keys(meta).length === 0 ? {} : { 'Upload-Metadata': metaOf(meta) }),
          ...headers,
        },
      });
      const location = res.headers.get('location') ?? '';
      return { res, url: new URL(location, base).toString() };
    };

    /** Sends a chunk. */
    const patch = (
      url: string,
      offset: number,
      bytes: Uint8Array,
      headers: Readonly<Record<string, string>> = {},
    ): Promise<Response> =>
      fetch(url, {
        method: 'PATCH',
        signal: AbortSignal.timeout(REQUEST_MS),
        headers: {
          ...tus,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': String(offset),
          ...headers,
        },
        body: bytes,
      });

    /** Asks where an upload stands. */
    const head = (url: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
      fetch(url, { method: 'HEAD', headers: { ...tus, ...headers } });

    /** Sends every chunk of `bytes` from `from` up to `to`; the answer of the last. */
    const sendAll = async (
      url: string,
      bytes: Uint8Array,
      from = 0,
      headers: Readonly<Record<string, string>> = {},
      chunk = CHUNK,
      to = bytes.length,
    ): Promise<Response> => {
      let res: Response | undefined;
      for (let offset = from; offset < to; offset += chunk) {
        res = await patch(
          url,
          offset,
          bytes.subarray(offset, Math.min(offset + chunk, to)),
          headers,
        );
        if (res.status >= 300) {
          return res;
        }
      }
      assert.ok(res !== undefined, 'no chunk was sent');
      return res;
    };

    test('[file-t4] a creation answers 201 with the address, the expiry and the tus headers', async () => {
      const { res, url } = await create('/files', 1000, { filename: 'a.bin' });
      assert.equal(res.status, 201);
      assert.match(url, /\/uploads\/files\/[A-Za-z0-9_-]{32}$/);
      assert.equal(res.headers.get('tus-resumable'), '1.0.0');
      assert.equal(res.headers.get('tus-max-size'), '1048576');
      assert.match(res.headers.get('tus-extension') ?? '', /termination/);
      assert.ok(Date.parse(res.headers.get('upload-expires') ?? '') > Date.now());
      const at = await head(url);
      assert.equal(at.status, 200);
      assert.equal(at.headers.get('upload-offset'), '0');
      assert.equal(at.headers.get('upload-length'), '1000');
      assert.equal(at.headers.get('cache-control'), 'no-store');
      assert.equal(at.headers.get('upload-metadata'), metaOf({ filename: 'a.bin' }));
    });

    test('[file-t5] chunks in order complete the upload; the handler gets the file and its answer is the last answer', async () => {
      const bytes = randomBytes(CHUNK * 3 + 1234);
      const { url } = await create('/files', bytes.length, { filename: 'data.bin' });
      const res = await sendAll(url, bytes);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('upload-offset'), String(bytes.length));
      const answer = (await res.json()) as Completed;
      assert.equal(answer.sha256, sha(bytes));
      assert.equal(answer.sizeBytes, bytes.length);
      assert.equal(answer.name, 'data.bin');
      assert.equal(answer.form, bucket === undefined ? 'path' : 'bucket');
      if (bucket !== undefined) {
        assert.equal(answer.key, url.split('/').at(-1));
      }
    });

    test('[file-t6] a cut upload resumes from the offset HEAD tells, on any call', async () => {
      const bytes = randomBytes(CHUNK * 2 + 10);
      const { url } = await create('/files', bytes.length);
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK))).status, 204);
      const at = await head(url);
      const offset = Number(at.headers.get('upload-offset'));
      assert.equal(offset, CHUNK);
      const res = await sendAll(url, bytes, offset);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as Completed).sha256, sha(bytes));
    });

    test('[file-t7] a chunk at a wrong offset answers 409 and changes nothing', async () => {
      const bytes = randomBytes(CHUNK * 2);
      const { url } = await create('/files', bytes.length);
      const ahead = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(ahead.status, 409);
      assert.equal(ahead.headers.get('tus-resumable'), '1.0.0');
      assert.equal(
        ((await ahead.json()) as { name: string }).name,
        'leyyo.file.chunked.UploadOffsetMismatchError',
      );
      assert.equal((await head(url)).headers.get('upload-offset'), '0');
    });

    test('[file-t8] a repeat of the last chunk is answered again and never written twice', async () => {
      const bytes = randomBytes(CHUNK * 2);
      const { url } = await create('/files', bytes.length);
      const first = bytes.subarray(0, CHUNK);
      assert.equal((await patch(url, 0, first)).status, 204);
      const again = await patch(url, 0, first);
      assert.equal(again.status, 204);
      assert.equal(again.headers.get('upload-offset'), String(CHUNK));
      const other = await patch(url, 0, randomBytes(CHUNK));
      assert.equal(other.status, 409);
      const last = bytes.subarray(CHUNK);
      assert.equal((await patch(url, CHUNK, last)).status, 200);
      const repeat = await patch(url, CHUNK, last);
      assert.equal(repeat.status, 200);
      assert.equal(repeat.headers.get('upload-offset'), String(bytes.length));
    });

    test('[file-t120] a repeat of the last chunk after completion gets the same status, headers and body', async () => {
      const bytes = randomBytes(CHUNK + 500);
      const { url } = await create('/files', bytes.length, { filename: 'lost.bin' });
      const first = await sendAll(url, bytes);
      assert.equal(first.status, 200);
      const answer = (await first.json()) as Completed;
      for (let round = 0; round < 2; round++) {
        const repeat = await patch(url, CHUNK, bytes.subarray(CHUNK));
        assert.equal(repeat.status, 200);
        assert.equal(repeat.headers.get('upload-offset'), String(bytes.length));
        assert.equal(repeat.headers.get('tus-resumable'), '1.0.0');
        assert.deepEqual(await repeat.json(), answer);
      }
    });

    test('[file-t121] a repeat of the last chunk while the upload is being completed is 423', async () => {
      const bytes = randomBytes(CHUNK + 50);
      const { url } = await create('/slow', bytes.length);
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK))).status, 204);
      let open = (): void => undefined;
      gate.open = new Promise<void>((resolve) => {
        open = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const completing = patch(url, CHUNK, bytes.subarray(CHUNK));
      await entered;
      const busy = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(busy.status, 423);
      assert.equal(
        ((await busy.json()) as { name: string }).name,
        'leyyo.file.chunked.ChunkedUploadBusyError',
      );
      open();
      const done = await completing;
      assert.equal(done.status, 200);
      const answer = (await done.json()) as Completed;
      delete gate.entered;
      delete gate.open;
      const repeat = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(repeat.status, 200);
      assert.deepEqual(await repeat.json(), answer);
    });

    test('[file-t122] after completion a chunk other than the last is 409, and the repeat still gets the answer', async () => {
      const bytes = randomBytes(CHUNK + 50);
      const { url } = await create('/files', bytes.length);
      const res = await sendAll(url, bytes);
      const answer = (await res.json()) as Completed;
      assert.equal((await patch(url, CHUNK, randomBytes(50))).status, 409);
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK))).status, 409);
      const repeat = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(repeat.status, 200);
      assert.deepEqual(await repeat.json(), answer);
    });

    test('[file-t123] an answer over CHUNKED_ANSWER_MAX_BYTES is not kept: the repeat answers 204 with the offset', async () => {
      const bytes = randomBytes(100);
      const { url } = await create('/large', bytes.length);
      const first = await patch(url, 0, bytes);
      assert.equal(first.status, 200);
      assert.equal(((await first.json()) as { padding: string }).padding.length, 70_000);
      const repeat = await patch(url, 0, bytes);
      assert.equal(repeat.status, 204);
      assert.equal(repeat.headers.get('upload-offset'), String(bytes.length));
    });

    test('[file-t124] a route with shouldKeepAnswer false keeps no answer: the repeat answers 204 with the offset', async () => {
      const bytes = randomBytes(100);
      const { url } = await create('/unkept', bytes.length);
      assert.equal((await patch(url, 0, bytes)).status, 200);
      const repeat = await patch(url, 0, bytes);
      assert.equal(repeat.status, 204);
      assert.equal(repeat.headers.get('upload-offset'), String(bytes.length));
    });

    test('[file-t9] a chunk over chunkSizeBytes is 413, past the length 400, of another type 415, without Tus-Resumable 412', async () => {
      const { url } = await create('/files', CHUNK + 10);
      assert.equal((await patch(url, 0, randomBytes(CHUNK + 1))).status, 413);
      const { url: small } = await create('/files', 10);
      assert.equal((await patch(small, 0, randomBytes(11))).status, 400);
      const typed = await patch(url, 0, randomBytes(10), { 'Content-Type': 'text/plain' });
      assert.equal(typed.status, 415);
      const old = await fetch(url, { method: 'HEAD', headers: { 'Tus-Resumable': '0.2.2' } });
      assert.equal(old.status, 412);
      assert.equal(old.headers.get('tus-version'), '1.0.0');
      assert.equal((await head(url)).headers.get('upload-offset'), '0');
    });

    test('[file-t10] a creation over maxSizeBytes is 413 with Tus-Max-Size; a deferred length or wrong metadata is 400', async () => {
      const big = await create('/files', 1_048_577);
      assert.equal(big.res.status, 413);
      assert.equal(big.res.headers.get('tus-max-size'), '1048576');
      const deferred = await fetch(`${base}/files`, {
        method: 'POST',
        headers: { ...tus, 'Upload-Defer-Length': '1' },
      });
      assert.equal(deferred.status, 400);
      for (const metadata of ['a b c', 'a !!!', 'a YQ==,a Yg==', 'a,b c']) {
        const res = await fetch(`${base}/files`, {
          method: 'POST',
          headers: { ...tus, 'Upload-Length': '10', 'Upload-Metadata': metadata },
        });
        assert.equal(res.status, 400, metadata);
      }
    });

    test('[file-t11] the declared rules refuse a creation before a byte is sent', async () => {
      const wrong = await create('/images', PNG.length, {
        filename: 'a.html',
        filetype: 'text/html',
      });
      assert.equal(wrong.res.status, 422);
      assert.equal(wrong.res.headers.get('location'), null);
      const named = await create('/images', PNG.length, {
        filename: '../a.png',
        filetype: 'image/png',
      });
      assert.equal(named.res.status, 422);
      const fine = await create('/images', PNG.length, {
        filename: 'a.png',
        filetype: 'image/png',
      });
      assert.equal(fine.res.status, 201);
      const res = await patch(fine.url, 0, PNG);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as Completed).mediaType, 'image/png');
    });

    test('[file-t12] content that breaks the rules is removed with its upload and answers 422', async () => {
      const lie = Buffer.from('<html><script>alert(1)</script></html>');
      const { url } = await create('/images', lie.length, {
        filename: 'a.png',
        filetype: 'image/png',
      });
      const res = await patch(url, 0, lie);
      assert.equal(res.status, 422);
      assert.equal((await head(url)).status, 404);
      if (bucket !== undefined) {
        assert.equal(await bucket.exists(url.split('/').at(-1) ?? ''), false);
      }
    });

    test('[file-t155] the stored type is the type the content shows; HTML declared as PNG is refused with its upload', async () => {
      const html = Buffer.from('<html><script>alert(1)</script></html>');
      const { url } = await create('/files', html.length, {
        filename: 'a.png',
        filetype: 'image/png',
      });
      const refused = await patch(url, 0, html);
      assert.equal(refused.status, 422);
      testMatch.like(await refused.json(), {
        name: 'leyyo.file.probe.FileTypeMismatchError',
        params: { declared: 'image/png', detected: 'application/octet-stream' },
      });
      assert.equal((await head(url)).status, 404);
      if (bucket !== undefined) {
        assert.equal(await bucket.exists(idOf(url)), false);
      }
      // A PNG declared as nothing in particular is stored as a PNG
      const sent = await create('/files', PNG.length, { filetype: 'application/octet-stream' });
      const done = await patch(sent.url, 0, PNG);
      assert.equal(done.status, 200);
      testMatch.like(await done.json(), { mediaType: 'image/png' });
      if (bucket !== undefined) {
        testMatch.like(await bucket.stat(idOf(sent.url)), { contentType: 'image/png' });
        await bucket.delete(idOf(sent.url));
      }
      if (!hasParts()) {
        return;
      }
      // Native parts start with the declared type: the completion refuses what contradicts it
      const bytes = Buffer.concat([html, randomBytes(PART + BIG_CHUNK)]);
      const big = await create('/big', bytes.length, { filetype: 'text/html' });
      const last = await sendAll(big.url, bytes, 0, {}, BIG_CHUNK);
      assert.equal(last.status, 422);
      assert.equal((await head(big.url)).status, 404);
      assert.equal(await bucket?.exists(idOf(big.url)), false);
    }, 60_000);

    test('[file-t156] a repeat of the last chunk by another caller is 404, before and after the completion', async () => {
      const ada = { 'test-user': 'ada' };
      const kemal = { 'test-user': 'kemal' };
      const bytes = randomBytes(CHUNK * 2);
      const { url } = await create('/files', bytes.length, {}, ada);
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK), ada)).status, 204);
      const last = bytes.subarray(CHUNK);
      assert.equal((await patch(url, CHUNK, last, kemal)).status, 404);
      assert.equal((await patch(url, CHUNK, last, ada)).status, 200);
      const stranger = await patch(url, CHUNK, last, kemal);
      assert.equal(stranger.status, 404);
      assert.equal((await patch(url, CHUNK, last)).status, 404);
      const repeat = await patch(url, CHUNK, last, ada);
      assert.equal(repeat.status, 200);
      testMatch.like(await repeat.json(), { sha256: sha(bytes) });
    });

    test('[file-t13] a termination removes the upload: 204, then 404', async () => {
      const { url } = await create('/files', CHUNK * 2);
      assert.equal((await patch(url, 0, randomBytes(CHUNK))).status, 204);
      const res = await fetch(url, { method: 'DELETE', headers: tus });
      assert.equal(res.status, 204);
      assert.equal((await head(url)).status, 404);
      assert.equal((await patch(url, CHUNK, randomBytes(CHUNK))).status, 404);
    });

    test('[file-t14] an expired upload is swept with its chunks and answers 404', async () => {
      const { url } = await create('/files', CHUNK * 2);
      assert.equal((await patch(url, 0, randomBytes(CHUNK))).status, 204);
      const removed = await main.sweep(Date.now() + main.settings.expiresInMs + 1);
      assert.ok(removed >= 1);
      assert.equal((await head(url)).status, 404);
    });

    test('[file-t15] only the caller who started an upload sees it; another gets 404', async () => {
      const ada = { 'test-user': 'ada' };
      const { url } = await create('/files', CHUNK * 2, {}, ada);
      assert.equal((await head(url, ada)).status, 200);
      assert.equal((await head(url, { 'test-user': 'kemal' })).status, 404);
      assert.equal((await head(url)).status, 404);
      assert.equal((await patch(url, 0, randomBytes(CHUNK), { 'test-user': 'kemal' })).status, 404);
      assert.equal((await patch(url, 0, randomBytes(CHUNK), ada)).status, 204);
      const other = await fetch(url.replace('/files/', '/buffers/'), {
        method: 'HEAD',
        headers: { ...tus, ...ada },
      });
      assert.equal(other.status, 404);
    });

    test('[file-t16] a caller with maxActivePerCaller uploads running gets 429 for one more', async () => {
      const user = { 'test-user': `u-${randomBytes(4).toString('hex')}` };
      assert.equal((await create('/limited', 100, {}, user)).res.status, 201);
      assert.equal((await create('/limited', 100, {}, user)).res.status, 201);
      const third = await create('/limited', 100, {}, user);
      assert.equal(third.res.status, 429);
      assert.equal(
        (await create('/limited', 100, {}, { 'test-user': 'someone-else' })).res.status,
        201,
      );
    });

    test('[file-t252] creations of one caller at once never pass maxActivePerCaller', async () => {
      const user = { 'test-user': `u-${randomBytes(4).toString('hex')}` };
      // A count that answers late, so every creation counts before any is written.
      const { store } = limited;
      const count = store.countActive.bind(store);
      const own = Object.getOwnPropertyDescriptor(store, 'countActive');
      Object.defineProperty(store, 'countActive', {
        configurable: true,
        value: async (callerKey: string, nowMs: number): Promise<number> => {
          const counted = await count(callerKey, nowMs);
          await new Promise((resolve) => setTimeout(resolve, 20));
          return counted;
        },
      });
      onTestFinished(() => {
        if (own === undefined) {
          Reflect.deleteProperty(store, 'countActive');
        } else {
          Object.defineProperty(store, 'countActive', own);
        }
      });
      const created = await Promise.all(
        Array.from({ length: 6 }, () => create('/limited', 100, {}, user)),
      );
      const statuses = created.map((c) => c.res.status).sort();
      assert.deepEqual(statuses, [201, 201, 429, 429, 429, 429]);
      for (const { res, url } of created) {
        if (res.status === 201) {
          const headers = { ...tus, ...user };
          assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 204);
        }
      }
      // The refused ones left nothing behind: the caller has its two slots again.
      assert.equal((await create('/limited', 100, {}, user)).res.status, 201);
      assert.equal((await create('/limited', 100, {}, user)).res.status, 201);
    });

    test('[file-t52] anonymous callers count by the address of the connection, never by X-Forwarded-For', async () => {
      // No test-user: anonymous. A new forwarded address per request is still the same caller.
      const forwarded = (n: number): Record<string, string> => ({
        'X-Forwarded-For': `203.0.113.${String(n)}`,
      });
      const first = await create('/limited', 100, {}, forwarded(1));
      const second = await create('/limited', 100, {}, forwarded(2));
      assert.equal(first.res.status, 201);
      assert.equal(second.res.status, 201);
      assert.equal((await create('/limited', 100, {}, forwarded(3))).res.status, 429);
      for (const { url } of [first, second]) {
        assert.equal((await fetch(url, { method: 'DELETE', headers: tus })).status, 204);
      }
    });

    test('[file-t65] a route without an owner takes every chunk, after a HEAD too, and answers the last', async () => {
      const bytes = randomBytes(2 * CHUNK + 300);
      const { res, url } = await create('/anonymous', bytes.length);
      assert.equal(res.status, 201);
      const bounded = { signal: AbortSignal.timeout(10_000) };
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK))).status, 204);
      const at = await fetch(url, { method: 'HEAD', headers: tus, ...bounded });
      assert.equal(at.headers.get('upload-offset'), String(CHUNK));
      assert.equal((await patch(url, CHUNK, bytes.subarray(CHUNK, 2 * CHUNK))).status, 204);
      const last = await patch(url, 2 * CHUNK, bytes.subarray(2 * CHUNK));
      assert.equal(last.status, 200);
      testMatch.like(await last.json(), { sizeBytes: bytes.length, sha256: sha(bytes) });
    });

    test('[file-t17] a failed handler gives the upload back: the repeat of the last chunk completes it again', async () => {
      const bytes = randomBytes(CHUNK + 100);
      const { url } = await create('/flaky', bytes.length);
      assert.equal((await patch(url, 0, bytes.subarray(0, CHUNK))).status, 204);
      state.failNext = true;
      const failed = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(failed.status, 500);
      if (bucket !== undefined) {
        assert.equal(await bucket.exists(url.split('/').at(-1) ?? ''), false);
      }
      const again = await patch(url, CHUNK, bytes.subarray(CHUNK));
      assert.equal(again.status, 200);
      assert.equal(((await again.json()) as Completed).sha256, sha(bytes));
    });

    test('[file-t18] an empty upload completes at its creation', async () => {
      const { res } = await create('/buffers', 0, { filename: 'empty.txt' });
      assert.equal(res.status, 201);
      const answer = (await res.json()) as Completed;
      assert.equal(answer.sizeBytes, 0);
      assert.equal(answer.form, 'buffer');
    });

    test('[file-t19] as buffer hands over the bytes; as path a temp file of mode 0600, removed after the call unless moved', async () => {
      const bytes = randomBytes(CHUNK + 7);
      const buffered = await create('/buffers', bytes.length);
      const one = await sendAll(buffered.url, bytes);
      assert.equal(((await one.json()) as Completed).sha256, sha(bytes));
      assert.ok(kept.file?.bytes !== undefined);
      const temp = await create('/paths', bytes.length);
      const two = await sendAll(temp.url, bytes);
      assert.equal(((await two.json()) as Completed).form, 'path');
      const path = (kept.file as ChunkedFile | undefined)?.path ?? '';
      assert.notEqual(path, '');
      assert.equal(kept.mode, 0o600);
      assert.equal(existsSync(path), false);
      const moved = await create('/paths', bytes.length, { keep: 'yes' });
      await sendAll(moved.url, bytes);
      assert.equal(sha(readFileSync(join(tempDir, 'kept.bin'))), sha(bytes));
    });

    /** Whether the target bucket takes native parts; the tests below need it. */
    const hasParts = (): boolean => bucket?.hasMultipart === true;

    /** The id of an upload of its address. */
    const idOf = (url: string): string => url.split('/').at(-1) ?? '';

    /** Whether a call failed because the multipart upload is gone. */
    const isGone = async (call: Promise<unknown>): Promise<boolean> => {
      const error = await testTool.rejectionOf(call);
      return error instanceof Error && error.name === 'BucketObjectNotFoundError';
    };

    test('[file-t139] native parts: the chunks go to the bucket as parts of one size while they arrive, the completion writes the rest', async () => {
      if (!hasParts()) {
        return;
      }
      const bytes = randomBytes(2 * PART + 2 * BIG_CHUNK + 100);
      const { url } = await create('/big', bytes.length, { filetype: 'application/x-test' });
      const id = idOf(url);
      const record = await main.store.find(id);
      testMatch.like(record?.multipart, { key: id, partBytes: PART });
      // Six chunks: one part of 5 MiB went to the bucket, the store keeps only what follows it.
      assert.equal((await sendAll(url, bytes, 0, {}, BIG_CHUNK, 6 * BIG_CHUNK)).status, 204);
      const parts = await main.store.parts(id);
      testMatch.like(parts, [{ partNumber: 1, sizeBytes: PART, endBytes: PART }]);
      let left = 0;
      for await (const chunk of main.store.chunks(id, PART)) {
        left += chunk.length;
      }
      assert.equal(left, BIG_CHUNK);
      const last = await sendAll(url, bytes, 6 * BIG_CHUNK, {}, BIG_CHUNK);
      assert.equal(last.status, 200);
      testMatch.like(await last.json(), { key: id, sizeBytes: bytes.length, sha256: sha(bytes) });
      testMatch.like(await bucket?.stat(id), {
        size: bytes.length,
        contentType: 'application/x-test',
      });
      assert.deepEqual(await main.store.parts(id), []);
      await bucket?.delete(id);
    }, 60_000);

    test('[file-t140] native parts: a failed handler keeps the object, and the repeat of the last chunk completes it again', async () => {
      if (!hasParts()) {
        return;
      }
      const bytes = randomBytes(PART + BIG_CHUNK + 10);
      const { url } = await create('/big', bytes.length);
      const id = idOf(url);
      const lastStart = PART + BIG_CHUNK;
      assert.equal((await sendAll(url, bytes, 0, {}, BIG_CHUNK, lastStart)).status, 204);
      state.failBig = true;
      const failed = await patch(url, lastStart, bytes.subarray(lastStart));
      assert.equal(failed.status, 500);
      assert.equal(await bucket?.exists(id), true);
      testMatch.like((await main.store.find(id))?.multipart, { isAssembled: true });
      const again = await patch(url, lastStart, bytes.subarray(lastStart));
      assert.equal(again.status, 200);
      assert.equal(((await again.json()) as Completed).sha256, sha(bytes));
      await bucket?.delete(id);
    }, 60_000);

    test('[file-t141] native parts: a termination gives the multipart upload up; a file of one part is put together at the end', async () => {
      if (!hasParts()) {
        return;
      }
      const bytes = randomBytes(PART + BIG_CHUNK);
      const { url } = await create('/big', bytes.length);
      const multipart = (await main.store.find(idOf(url)))?.multipart;
      assert.ok(multipart !== undefined);
      assert.equal((await sendAll(url, bytes, 0, {}, BIG_CHUNK, PART)).status, 204);
      const deleted = await fetch(url, { method: 'DELETE', headers: tus });
      assert.equal(deleted.status, 204);
      const upload = { key: multipart.key, uploadId: multipart.uploadId };
      assert.ok(await isGone(bucket?.putPart(upload, 1, new Uint8Array(1)) ?? Promise.resolve()));
      const small = await create('/big', PART);
      assert.equal((await main.store.find(idOf(small.url)))?.multipart, undefined);
      const done = await sendAll(small.url, randomBytes(PART), 0, {}, BIG_CHUNK);
      assert.equal(done.status, 200);
      await bucket?.delete(idOf(small.url));
    }, 60_000);

    test('[file-t146] native parts: a multipart upload lost before the completion ends the upload with 404', async () => {
      if (!hasParts()) {
        return;
      }
      const bytes = randomBytes(PART + BIG_CHUNK);
      const { url } = await create('/big', bytes.length);
      const multipart = (await main.store.find(idOf(url)))?.multipart;
      assert.ok(multipart !== undefined);
      assert.equal((await sendAll(url, bytes, 0, {}, BIG_CHUNK, PART)).status, 204);
      // A rule of the storage removed the open upload.
      await bucket?.abortMultipart({ key: multipart.key, uploadId: multipart.uploadId });
      const last = await sendAll(url, bytes, PART, {}, BIG_CHUNK);
      assert.equal(last.status, 404);
      assert.equal((await head(url)).status, 404);
    }, 60_000);

    test('[file-t142] native parts: the sweep gives up the multipart upload of an expired upload', async () => {
      if (!hasParts()) {
        return;
      }
      const bytes = randomBytes(PART + BIG_CHUNK);
      const { url } = await create('/big', bytes.length);
      const multipart = (await main.store.find(idOf(url)))?.multipart;
      assert.ok(multipart !== undefined);
      assert.equal((await sendAll(url, bytes, 0, {}, BIG_CHUNK, PART)).status, 204);
      assert.ok((await main.sweep(Date.now() + 365 * 24 * 3_600_000)) >= 1);
      assert.equal(await main.store.find(idOf(url)), undefined);
      const upload = { key: multipart.key, uploadId: multipart.uploadId };
      assert.ok(await isGone(bucket?.putPart(upload, 1, new Uint8Array(1)) ?? Promise.resolve()));
    }, 60_000);
  });
}
