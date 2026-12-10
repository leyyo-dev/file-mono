import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  Field,
  GatewayTimeoutError,
  Output,
  provider,
  type HandlerContext,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { fileHooks, type FileLookup } from '@leyyo/file';
import { FileHookMemory } from '@leyyo/file/testing';
import { Controller, HTTP_RESPONSE, httpServer } from '@leyyo/server';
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

/** The answer of a route that declares its output. */
class PhotoDto {
  @Field('string')
  name!: string;
}

/** The gate of the slow handler and how often it ran. */
const slowHandler: { gate: Promise<void>; calls: number } = { gate: Promise.resolve(), calls: 0 };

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

  /** Sets a cookie of its own with its answer. */
  @ChunkedUpload({ path: '/cookie', chunkSizeBytes: 65_536 })
  @Output('unknown')
  cookie(file: ChunkedFile, ctx?: HandlerContext): Promise<{ name: string }> {
    seen.file = file;
    ctx?.find(HTTP_RESPONSE)?.setCookie('session', 's-1', { httpOnly: true });
    return Promise.resolve({ name: file.name ?? '' });
  }

  /** Waits for the test before it answers: a handler longer than the completion lease. */
  @ChunkedUpload({ path: '/slow', chunkSizeBytes: 65_536 })
  @Output('unknown')
  async slow(file: ChunkedFile): Promise<{ name: string }> {
    seen.file = file;
    slowHandler.calls++;
    await slowHandler.gate;
    return { name: file.name ?? '' };
  }

  /** Declares its output: only the answer of the completion is checked against it. */
  @ChunkedUpload({ path: '/typed', chunkSizeBytes: 65_536 })
  @Output(PhotoDto)
  typed(file: ChunkedFile): Promise<{ name: string }> {
    seen.file = file;
    return Promise.resolve({ name: file.name ?? '' });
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
  test('[file-t196] a file hook opens the bucket stream lazily and cancels it on early exit', async () => {
    const cancelled = vi.fn();
    const seenChunks: Uint8Array[] = [];
    let opened = 0;
    const base = await start(async () => {
      const bucket = BucketMemory.create('frames').configure({}).attach();
      await bucket.connect();
      const get = bucket.get.bind(bucket);
      vi.spyOn(bucket, 'read').mockRejectedValue(new Error('whole object reads are forbidden'));
      vi.spyOn(bucket, 'get').mockImplementation(async (key, options) => {
        opened++;
        const object = await get(key, options);
        await object.body.cancel();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(PNG.subarray(0, 4)));
            controller.enqueue(new Uint8Array(PNG.subarray(4)));
          },
          cancel: cancelled,
        });
        return { ...object, body };
      });
      const hook = FileHookMemory.create().attach();
      const save = hook.save.bind(hook);
      vi.spyOn(hook, 'save').mockImplementation(async (content, input) => {
        assert.equal(opened, 0);
        assert.equal(input.location?.bucket, 'frames');
        assert.ok(!(content instanceof Uint8Array));
        for await (const bytes of content) {
          seenChunks.push(bytes);
          break;
        }
        const first = seenChunks[0];
        assert.ok(first);
        async function* selected(): AsyncGenerator<Uint8Array> {
          assert.ok(first);
          yield await Promise.resolve(first);
        }
        return save(selected(), input);
      });
      ChunkedUploader.create().store(memoryChunkStore()).target('frames').hook(hook).attach();
    });
    const res = await upload(base, '/plain');
    assert.equal(res.status, 200);
    assert.deepEqual(seenChunks, [new Uint8Array(PNG.subarray(0, 4))]);
    assert.equal(opened, 1);
    assert.equal(cancelled.mock.calls.length, 1);
  });

  test('[file-t209] a completion that loses its claim after save deletes the file of a removed upload; a taken-over one keeps it', async () => {
    const store = memoryChunkStore();
    let hook: FileHookMemory | undefined;
    const saved: string[] = [];
    let loseClaim: (id: string) => Promise<void> = () => Promise.resolve();
    const base = await start(async () => {
      const bucket = BucketMemory.create('frames').configure({}).attach();
      await bucket.connect();
      hook = FileHookMemory.create().attach();
      const save = hook.save.bind(hook);
      vi.spyOn(hook, 'save').mockImplementation(async (content, input) => {
        const lookup = await save(content, input);
        saved.push(lookup.id);
        // The claim runs out right after the save.
        await loseClaim(input.idempotencyKey ?? '');
        return lookup;
      });
      ChunkedUploader.create().store(store).target('frames').hook(hook).attach();
    });

    loseClaim = (id) => store.remove(id);
    const removed = await upload(base, '/plain');
    assert.equal(removed.status, 423);
    assert.equal(saved.length, 1);
    assert.equal(await hook?.info(saved[0] ?? ''), undefined);

    // Another call took the upload over: its save answers the same file, which stays.
    loseClaim = async (id) => {
      const later = Date.now() + 3_600_000;
      assert.equal(await store.claim(id, later, later + 1_000, 'other'), true);
    };
    const taken = await upload(base, '/plain');
    assert.equal(taken.status, 423);
    assert.equal(saved.length, 2);
    testMatch.like(await hook?.info(saved[1] ?? ''), { state: 'newly' });
  });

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

  test('[file-t216] a HEAD of an upload whose last chunk failed completes it, so a full offset means the file exists', async () => {
    const hook = FileHookMemory.create().attach();
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).hook(hook).attach();
      return Promise.resolve();
    });
    const save = hook.save.bind(hook);
    const failed = vi
      .spyOn(hook, 'save')
      .mockRejectedValueOnce(new GatewayTimeoutError())
      .mockImplementation(save);
    const { res, url } = await uploadAt(base, '/plain');
    assert.equal(res.status, 504);
    assert.equal(hook.ids.length, 0);
    delete seen.file;
    const head = await fetch(url, { method: 'HEAD', headers: tus });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('upload-offset'), String(PNG.length));
    assert.equal(failed.mock.calls.length, 2);
    assert.equal(hook.ids.length, 1);
    assert.notEqual(seen.file, undefined);
    // The completion's answer is kept: the last chunk again gets the lookup.
    const repeat = await patchAt(url);
    assert.equal(repeat.status, 200);
    assert.equal(((await repeat.json()) as FileLookup).id, hook.ids[0]);
  });

  test('[file-t227] a handler that runs longer than the completion lease keeps the claim, so a removal meanwhile is refused (423)', async () => {
    const hook = FileHookMemory.create().attach();
    const base = await start(() => {
      ChunkedUploader.create()
        .store(memoryChunkStore())
        .hook(hook)
        .options({ completionLeaseMs: 150 })
        .attach();
      return Promise.resolve();
    });
    let open!: () => void;
    slowHandler.calls = 0;
    slowHandler.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const created = await fetch(`${base}/slow`, {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(PNG.length) },
    });
    const url = new URL(created.headers.get('location') ?? '', base).toString();
    const patching = patchAt(url);
    await vi.waitFor(() => {
      assert.equal(slowHandler.calls, 1);
    });
    // Three leases while the handler waits: without the renewal the claim ran out long ago.
    await testTool.settle(450);
    // A removal finds the claim held: it is refused (423), so the upload is not taken from the
    // completion that still runs.
    const removal = await fetch(url, { method: 'DELETE', headers: tus });
    assert.equal(removal.status, 423);
    assert.equal(slowHandler.calls, 1);
    open();
    const res = await patching;
    assert.equal(res.status, 200);
    assert.equal(slowHandler.calls, 1);
    assert.equal(hook.ids.length, 1);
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

  test('[file-t166] a repeat of the last chunk gets the kept answer without the headers the handler set itself', async () => {
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).attach();
      return Promise.resolve();
    });
    const { res, url } = await uploadAt(base, '/cookie');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie') ?? '', /^session=s-1/);
    const answer: unknown = await res.json();
    const repeat = await patchAt(url);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.headers.get('set-cookie'), null);
    assert.equal(repeat.headers.get('upload-offset'), String(PNG.length));
    assert.deepEqual(await repeat.json(), answer);
  });

  test('[file-t167] a route with an output type answers the creation, HEAD and a chunk with headers only, unchecked; the completion answers the type', async () => {
    const base = await start(() => {
      ChunkedUploader.create().store(memoryChunkStore()).attach();
      return Promise.resolve();
    });
    const created = await fetch(`${base}/typed`, {
      method: 'POST',
      headers: {
        ...tus,
        'Upload-Length': String(PNG.length),
        'Upload-Metadata': `filename ${Buffer.from('dot.png').toString('base64')}`,
      },
    });
    assert.equal(created.status, 201);
    const url = new URL(created.headers.get('location') ?? '', base).toString();
    const half = 20;
    const first = await fetch(url, {
      method: 'PATCH',
      headers: {
        ...tus,
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
      },
      body: PNG.subarray(0, half),
    });
    assert.equal(first.status, 204);
    const head = await fetch(url, { method: 'HEAD', headers: tus });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('upload-offset'), String(half));
    const last = await fetch(url, {
      method: 'PATCH',
      headers: {
        ...tus,
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': String(half),
      },
      body: PNG.subarray(half),
    });
    assert.equal(last.status, 200);
    assert.deepEqual(await last.json(), { name: 'dot.png' });
  });
});
