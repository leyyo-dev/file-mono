// The server of the chunked upload bench: an application as a service writes it, in a process of
// its own, so `process.cpuUsage()` counts the server alone (the threads of its file system and of
// its collector too) and the client of the bench shares neither its event loop nor its processor
// time. Only `bench-server.ts` starts this file.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { BucketFs } from '@leyyo/bucket-fs';
import { Get } from '@leyyo/common-http';
import { Output } from '@leyyo/core';
import {
  ChunkedUpload,
  ChunkedUploader,
  chunkedUploaders,
  chunkStores,
  type ChunkedFile,
} from '@leyyo/file-chunked';
import { ChunkedFiles } from '@leyyo/file-chunked-files';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

/** The largest chunk, the body of one PATCH: 8 MiB, as the large-upload sample sends it. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const ROOT = process.env['BENCH_ROOT'] ?? '';
/** `files` (the folder store, as the sample has it) or `memory`. */
const STORE = process.env['BENCH_STORE'] ?? 'files';
/** `fs` (a folder bucket, as the sample has it: native parts) or `path` (no bucket, a temp file). */
const TARGET = process.env['BENCH_TARGET'] ?? 'fs';

// The default log writer of the core writes to stdout; nobody reads it here.
process.stdout.write = (): boolean => true;

/** The objects the uploads of a round left in the bucket. */
const keys: string[] = [];

@Controller({ path: '/videos' })
class VideosController {
  @ChunkedUpload({
    path: '/chunked',
    chunkSizeBytes: CHUNK_BYTES,
    maxSizeBytes: 2 * 1024 * 1024 * 1024,
    ...(TARGET === 'fs' ? {} : { as: 'path' as const }),
  })
  @Output('unknown')
  uploaded(file: ChunkedFile): { readonly size: number } {
    if (file.key !== undefined) {
      keys.push(file.key);
    }
    return { size: file.sizeBytes };
  }

  /** The small request of the bench: how long it waits is how long other requests wait. */
  @Get('/small')
  @Output('unknown')
  small(): { readonly ok: true } {
    return { ok: true };
  }
}

const node = NodeHttpProvider.create()
  .http({ port: 0, host: '127.0.0.1', bodyLimitBytes: CHUNK_BYTES })
  .attach();
if (STORE === 'files') {
  ChunkedFiles.create()
    .configure({ folder: `${ROOT}/chunks` })
    .attach();
} else {
  chunkStores.attachMemory('main', {
    memory: { reason: 'the bench measures the flow without the folder store' },
  });
}
const setup = ChunkedUploader.create();
const bucket =
  TARGET === 'fs'
    ? BucketFs.create('videos')
        .configure({ name: 'videos', root: `${ROOT}/buckets`, shouldCreate: true })
        .attach()
    : undefined;
if (bucket !== undefined) {
  await bucket.connect();
  setup.target(bucket);
}
setup.attach();
await chunkedUploaders.start();
httpServer.mount({ controllers: [VideosController] });
await httpServer.listen();

const loop = monitorEventLoopDelay({ resolution: 1 });
loop.enable();
const address = node.native.address();
process.send?.({ port: typeof address === 'object' && address !== null ? address.port : 0 });

// A bench that is killed closes the channel: without this the server lived on for hours.
process.once('disconnect', () => {
  process.exit(0);
});

process.on('message', (message: unknown) => {
  if (message === 'mark') {
    // What the process used so far, and how late its event loop ran since the last mark.
    const { user, system } = process.cpuUsage();
    const thread = process.threadCpuUsage();
    process.send?.({
      cpuUs: user + system,
      systemUs: system,
      mainThreadUs: thread.user + thread.system,
      loopMaxMs: loop.max / 1e6,
      rssBytes: process.memoryUsage.rss(),
    });
    loop.reset();
    return;
  }
  if (message === 'clear') {
    // Between two rounds: the objects of the last one go, so the disk holds one round.
    void Promise.all(keys.splice(0).map(async (key) => bucket?.delete(key))).then(() => {
      process.send?.({ isCleared: true });
    });
    return;
  }
  void chunkedUploaders
    .stop()
    .then(() => httpServer.close())
    .then(() => {
      process.exit(0);
    });
});
