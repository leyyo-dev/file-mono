import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, Output, provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { fileHooks, type FileLookup } from '@leyyo/file';
import { FileHookMemory } from '@leyyo/file/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { memoryChunkStore } from '@leyyo/file-chunked/testing';

/** A PNG of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tus = { 'Tus-Resumable': '1.0.0' };

/** What the handlers got, by route. */
const seen: { file?: ChunkedFile } = {};

@Controller({ path: '/files' })
class FileController {
  /** Returns nothing: the answer is the lookup of the new file. */
  @ChunkedUpload({ path: '/plain', chunkSizeBytes: 65_536, ruleId: 'avatars' })
  @Output('unknown')
  plain(file: ChunkedFile): Promise<void> {
    seen.file = file;
    return Promise.resolve();
  }

  /** Answers of its own, the lookup inside. */
  @ChunkedUpload({ path: '/own', chunkSizeBytes: 65_536 })
  @Output('unknown')
  own(file: ChunkedFile): Promise<{ kept: string | undefined }> {
    seen.file = file;
    return Promise.resolve({ kept: file.lookup?.id });
  }
}

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
  fileHooks.$testReset();
  buckets.$testReset();
  delete seen.file;
});

/** Starts a server with the uploader `setup` makes; gives the base address. */
const start = async (setup: () => Promise<void>): Promise<string> => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  await setup();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [FileController] });
  const address = await server.listen();
  return `http://127.0.0.1:${String(address.port)}/files`;
};

/** Uploads the PNG in one chunk; the answer of the last chunk. */
const upload = async (base: string, path: string): Promise<Response> =>
  (await uploadAt(base, path)).res;

/** Uploads the PNG in one chunk; the answer of the last chunk and the address of the upload. */
const uploadAt = async (base: string, path: string): Promise<{ res: Response; url: string }> => {
  const created = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      ...tus,
      'Upload-Length': String(PNG.length),
      'Upload-Metadata': `filename ${Buffer.from('dot.png').toString('base64')}`,
    },
  });
  assert.equal(created.status, 201);
  const url = new URL(created.headers.get('location') ?? '', base).toString();
  return { res: await patchAt(url), url };
};

/** Sends the PNG as the one chunk of an upload. */
const patchAt = (url: string): Promise<Response> =>
  fetch(url, {
    method: 'PATCH',
    headers: {
      ...tus,
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Offset': '0',
    },
    body: PNG,
  });

describe('chunked uploads through a file hook', () => {
  test('[file-t62] with a target, the bytes go to the bucket, the hook saves a newly file and the answer is its lookup', async () => {
    let hook: FileHookMemory | undefined;
    const base = await start(async () => {
      const bucket = BucketMemory.create('frames').configure({}).attach();
      await bucket.connect();
      hook = FileHookMemory.create().attach();
      ChunkedUploader.create().store(memoryChunkStore()).target('frames').hook('main').attach();
    });
    const res = await upload(base, '/plain');
    assert.equal(res.status, 200);
    const lookup = (await res.json()) as FileLookup;
    testMatch.like(lookup, { name: 'dot.png', mimeType: 'image/png', sizeBytes: PNG.length });
    testMatch.like(seen.file, { form: 'bucket', lookup, key: seen.file?.uploadId });
    testMatch.like(await hook?.info(lookup.id), { state: 'newly', owners: [] });
    // The upload's id makes a repeat give the same file; the service learns where the bytes are.
    testMatch.like(hook?.calls[0], {
      op: 'save',
      input: {
        ruleId: 'avatars',
        idempotencyKey: seen.file?.uploadId,
        location: { bucket: 'frames', key: seen.file?.key },
      },
    });
    // The bucket keeps the object the service was told about.
    assert.equal((await buckets.get('frames').read(seen.file?.key ?? '')).length, PNG.length);
  });

  test('[file-t126] a client that lost the answer gets the same lookup again by repeating the last chunk; the file is saved once', async () => {
    const hook = FileHookMemory.create().attach();
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).hook(hook).attach();
      return Promise.resolve();
    });
    const { res, url } = await uploadAt(base, '/plain');
    assert.equal(res.status, 200);
    const lookup = (await res.json()) as FileLookup;
    const repeat = await patchAt(url);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), lookup);
    assert.equal(hook.calls.filter((c) => c.op === 'save').length, 1);
    testMatch.same(hook.ids, [lookup.id]);
  });

  test('[file-t63] without a target the hook saves the temp file; a handler that answers keeps its answer', async () => {
    const hook = FileHookMemory.create().attach();
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).hook(hook).attach();
      return Promise.resolve();
    });
    const res = await upload(base, '/own');
    assert.equal(res.status, 200);
    const answer = (await res.json()) as { kept: string };
    assert.equal(answer.kept, seen.file?.lookup?.id);
    testMatch.like(seen.file, { form: 'path', lookup: { mimeType: 'image/png' } });
    testMatch.same(hook.ids, [answer.kept]);
  });

  test('[file-t64] without a hook nothing changes: no lookup; a hook that is not attached stops the start', async () => {
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).attach();
      return Promise.resolve();
    });
    assert.equal((await upload(base, '/plain')).status, 204);
    assert.equal(seen.file?.lookup, undefined);
    await chunkedUploaders.stop();
    chunkedUploaders.$testReset();
    ChunkedUploader.create('other').store(memoryChunkStore()).hook('missing').attach();
    assert.equal(
      await testTool.rejectionCodeOf(chunkedUploaders.start()),
      'leyyo.file.chunked.hook-not-found',
    );
  });
});
