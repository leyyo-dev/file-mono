import { afterAll, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { config, Field, Output, provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';

const CLIP = fileURLToPath(new URL('../../probe/test/fixtures/clip.mp4', import.meta.url));

class Clip {
  @Field('string')
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
  @Field('number')
  durationSeconds!: number;
}

/** The answer of every route: what the content rules read. */
const seen = (file: ChunkedFile): { readonly durationSeconds: number } => ({
  durationSeconds: (file.checked as Clip).durationSeconds,
});

const sizes = { chunkSizeBytes: 65_536, maxSizeBytes: 1_048_576 };
const rules = { content: Clip };
/** Filled before the first upload: the stand-in for ffprobe. */
const probe = { ffprobePath: '' };

@Controller({ path: '/clips' })
class ClipController {
  @ChunkedUpload({ path: '/bucket', ...sizes, rules, probe })
  @Output('unknown')
  toBucket(file: ChunkedFile): { readonly durationSeconds: number } {
    return seen(file);
  }

  @ChunkedUpload({ path: '/buffer', ...sizes, as: 'buffer', rules, probe })
  @Output('unknown')
  toBuffer(file: ChunkedFile): { readonly durationSeconds: number } {
    return seen(file);
  }

  @ChunkedUpload({ path: '/path', ...sizes, as: 'path', rules, probe })
  @Output('unknown')
  toPath(file: ChunkedFile): { readonly durationSeconds: number } {
    return seen(file);
  }
}

const bucket = BucketMemory.create('clips').configure({}).attach();
let base = '';
let folder = '';
let temp = '';

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'leyyo-duration-'));
  temp = join(folder, 'temp');
  probe.ffprobePath = join(folder, 'ffprobe');
  // Keeps the source it was given (the last argument) and, of a file, its bytes.
  await writeFile(
    probe.ffprobePath,
    [
      '#!/bin/sh',
      'for source; do :; done',
      `printf "%s" "$source" > "${folder}/source"`,
      `[ -f "$source" ] && cp "$source" "${folder}/copy"`,
      'echo \'{"format":{"duration":"1.5"}}\'',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  config.load({ sources: [testTool.source({})] });
  await bucket.connect();
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  ChunkedUploader.create().target(bucket).options({ tempDir: temp }).attach();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [ClipController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/clips`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
  await bucket.close();
  buckets.$testReset();
  await rm(folder, { recursive: true, force: true });
});

/** Uploads the clip in one chunk; the answer of the last one. */
async function upload(path: string): Promise<{ status: number; body: unknown }> {
  const bytes = await readFile(CLIP);
  const tus = { 'Tus-Resumable': '1.0.0' };
  const created = await fetch(`${base}/${path}`, {
    method: 'POST',
    headers: { ...tus, 'Upload-Length': String(bytes.length) },
  });
  assert.equal(created.status, 201);
  const done = await fetch(new URL(created.headers.get('location') ?? '', `${base}/${path}`), {
    method: 'PATCH',
    headers: { ...tus, 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    body: bytes,
  });
  return { status: done.status, body: await done.json() };
}

const source = (): Promise<string> => readFile(join(folder, 'source'), 'utf8');

describe('durationSeconds in the content rules', () => {
  test('[file-t344] a video in a bucket with links is read through a short-lived link', async () => {
    const links = vi.spyOn(bucket, 'hasLinks', 'get').mockReturnValue(true);
    const sign = vi
      .spyOn(bucket, 'signUrl')
      .mockImplementation((key) => Promise.resolve(`https://files.example/${key}?sig=1`));
    try {
      testMatch.same(await upload('bucket'), { status: 200, body: { durationSeconds: 1.5 } });
      assert.match(await source(), /^https:\/\/files\.example\/.+\?sig=1$/);
      testMatch.same(sign.mock.calls[0]?.[1], { expiresInSeconds: 600 });
    } finally {
      links.mockRestore();
      sign.mockRestore();
    }
  });

  test('[file-t345] without a link, and in memory, it is read from a temp file that goes after the check', async () => {
    const links = vi.spyOn(bucket, 'hasLinks', 'get').mockReturnValue(false);
    try {
      for (const path of ['bucket', 'buffer', 'path']) {
        testMatch.same(await upload(path), { status: 200, body: { durationSeconds: 1.5 } }, path);
        assert.ok((await source()).startsWith(temp), path);
        assert.deepEqual(await readFile(join(folder, 'copy')), await readFile(CLIP), path);
        assert.deepEqual(await readdir(temp), [], path);
        await rm(join(folder, 'copy'));
      }
    } finally {
      links.mockRestore();
    }
  });
});
