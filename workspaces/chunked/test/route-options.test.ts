import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, Output, provider, registry } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BodyLimit, routesOf } from '@leyyo/common-http';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  type ChunkedFile,
} from '@leyyo/file-chunked';

const CHUNK = 4096;
const ORIGIN = 'https://app.example.com';

@BodyLimit(100)
@Controller({ path: '/media' })
class MediaController {
  @ChunkedUpload({ path: '/uploads', chunkSizeBytes: CHUNK, as: 'buffer', maxSizeBytes: 65_536 })
  @Output('unknown')
  uploaded(file: ChunkedFile): { readonly sizeBytes: number } {
    return { sizeBytes: file.sizeBytes };
  }
}

let base = '';

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  // A server limit far below the chunk: the routes of @ChunkedUpload read bodies within the chunk.
  const server = NodeHttpProvider.create()
    .http({ port: 0, host: '127.0.0.1', bodyLimitBytes: 1000, cors: { origins: [ORIGIN] } })
    .attach();
  ChunkedUploader.create().attach();
  await chunkedUploaders.start();
  httpServer.mount({ controllers: [MediaController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/media/uploads`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  await chunkedUploaders.stop();
  chunkedUploaders.$testReset();
});

/** Starts an upload of `lengthBytes`; its address. */
async function create(lengthBytes: number): Promise<string> {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(lengthBytes) },
  });
  assert.equal(res.status, 201);
  return new URL(res.headers.get('location') ?? '', base).href;
}

/** Sends a chunk at offset 0. */
const patch = (url: string, bytes: Uint8Array): Promise<Response> =>
  fetch(url, {
    method: 'PATCH',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
    },
    body: bytes,
  });

describe('the route options of @ChunkedUpload', () => {
  test("[file-t255] the routes read bodies within chunkSizeBytes, whatever the server's bodyLimitBytes or the class's @BodyLimit", async () => {
    const routes = routesOf(MediaController);
    assert.deepEqual(
      routes.map((r) => `${r.method} ${r.path} ${String(r.bodyLimitBytes)}`).sort(),
      [
        `DELETE /uploads/:uploadId ${String(CHUNK)}`,
        `GET /uploads/:uploadId ${String(CHUNK)}`,
        `OPTIONS /uploads ${String(CHUNK)}`,
        `OPTIONS /uploads/:uploadId ${String(CHUNK)}`,
        `PATCH /uploads/:uploadId ${String(CHUNK)}`,
        `POST /uploads ${String(CHUNK)}`,
      ],
    );
    const whole = await patch(await create(CHUNK), new Uint8Array(CHUNK).fill(7));
    assert.equal(whole.status, 200);
    assert.deepEqual(await whole.json(), { sizeBytes: CHUNK });
    const over = await patch(await create(CHUNK * 2), new Uint8Array(CHUNK + 1).fill(7));
    assert.equal(over.status, 413);
    assert.equal(over.headers.get('tus-resumable'), '1.0.0');
  });

  test('[file-t256] OPTIONS of the creation and of an upload tells the tus version, extensions and largest size; a CORS preflight is still the server’s', async () => {
    const url = await create(10);
    for (const [target, allow] of [
      [base, 'POST, OPTIONS'],
      [url, 'GET, HEAD, PATCH, DELETE, OPTIONS'],
    ] as const) {
      // No Tus-Resumable on the request: OPTIONS never names the version.
      const res = await fetch(target, { method: 'OPTIONS', headers: { Origin: ORIGIN } });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('tus-resumable'), '1.0.0');
      assert.equal(res.headers.get('tus-version'), '1.0.0');
      assert.equal(res.headers.get('tus-extension'), 'creation,expiration,termination');
      assert.equal(res.headers.get('tus-max-size'), '65536');
      assert.equal(res.headers.get('allow'), allow);
      assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    }
    const preflight = await fetch(url, {
      method: 'OPTIONS',
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'tus-resumable, upload-offset, content-type',
      },
    });
    assert.ok(preflight.status === 204 || preflight.status === 200);
    assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(preflight.headers.get('tus-version'), null);
  });

  test('[file-t257] a @BodyLimit of its own on a method of @ChunkedUpload is refused when the class is decorated, above or below it', () => {
    const above = testTool.errorOf(() => {
      class Above {
        @BodyLimit(CHUNK * 2)
        @ChunkedUpload({ chunkSizeBytes: CHUNK })
        uploaded(file: ChunkedFile): ChunkedFile {
          return file;
        }
      }
      // Held at the import, thrown by the start's check (nvl-1021).
      registry.check();
      return Above;
    });
    const below = testTool.errorOf(() => {
      class Below {
        @ChunkedUpload({ chunkSizeBytes: CHUNK })
        @BodyLimit(CHUNK * 2)
        uploaded(file: ChunkedFile): ChunkedFile {
          return file;
        }
      }
      registry.check();
      return Below;
    });
    for (const error of [above, below]) {
      assert.ok(error instanceof DeveloperError);
      assert.equal(error.code, 'leyyo.core.decorator.repeated');
    }
  });
});
