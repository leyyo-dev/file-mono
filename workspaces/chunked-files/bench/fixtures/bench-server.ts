import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { Agent, request, type IncomingHttpHeaders } from 'node:http';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DeveloperError } from '@leyyo/core';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** The server as one JavaScript file; below `node_modules`, so git and the tools skip it. */
const BUNDLE = join(ROOT, 'node_modules', '.cache', 'leyyo-bench', 'serve.mjs');
/** A chunk of the bench, the body of one PATCH: 8 MiB, as the large-upload sample sends it. */
const CHUNK_BYTES = 8 * 1024 * 1024;
/** The time between two small requests while an upload runs. */
const SMALL_EVERY_MS = 20;
const TUS = { 'Tus-Resumable': '1.0.0' } as const;

/** Where the chunks wait and where the file ends. */
export interface BenchSetup {
  /** `files`: `ChunkedFiles` on a folder; `memory`: the memory store. */
  readonly store: 'files' | 'memory';
  /** `fs`: a `BucketFs` bucket (native parts); `path`: no bucket, a temp file. */
  readonly target: 'fs' | 'path';
}

/** One upload, as the server and a second client saw it. */
export interface BenchRound {
  /** The time of the upload, per chunk. */
  readonly wallMs: number;
  /** The processor time of the server process (user and system, every thread), per chunk. */
  readonly cpuMs: number;
  /** Its system part. */
  readonly systemMs: number;
  /** The part of its main thread: what the event loop itself ran. */
  readonly mainThreadMs: number;
  /** The longest a small request waited for its answer while the upload ran. */
  readonly waitMaxMs: number;
  /** How late the event loop of the server ran at most (`monitorEventLoopDelay`). */
  readonly loopMaxMs: number;
  /** The resident memory of the server at the end. */
  readonly rssMiB: number;
}

/** What the server answers to `mark`. */
interface Mark {
  readonly cpuUs: number;
  readonly systemUs: number;
  readonly mainThreadUs: number;
  readonly loopMaxMs: number;
  readonly rssBytes: number;
}

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
}

/**
 * The server of the chunked upload bench (`serve.ts`) as a process of its own, and the tus client
 * that uploads to it over `node:http` on the loopback while a second connection asks a small
 * request. The rounds of a setup are kept by their number, so the rows of a table (time,
 * processor, wait) read the same uploads.
 */
export class BenchServer {
  /** The servers run the built packages (`npm run build`), as a deployed application does. */
  static readonly isBuilt =
    existsSync(join(ROOT, 'dist', 'index.js')) &&
    existsSync(join(ROOT, '..', 'chunked', 'dist', 'index.js'));

  /** The load average of the machine over the last minute, for the text that quotes a number. */
  static get load(): string {
    return (loadavg()[0] ?? 0).toFixed(1);
  }

  private _child: ChildProcess | undefined;
  private _folder = '';
  private _port = 0;
  private readonly _uploads = new Agent({ keepAlive: true });
  private readonly _smalls = new Agent({ keepAlive: true });
  private readonly _chunk = randomBytes(CHUNK_BYTES);
  private readonly _rounds = new Map<number, Promise<BenchRound>>();

  constructor(
    private readonly _setup: BenchSetup,
    private readonly _chunks: number,
  ) {
    // The head of an MP4 file, so the declared type is what the content shows.
    this._chunk.writeUInt32BE(32, 0);
    this._chunk.write('ftypisom', 4, 'latin1');
  }

  /** Builds and starts the server and sends two small uploads, so the code of the routes is warm. */
  async start(): Promise<void> {
    await build({
      entryPoints: [fileURLToPath(new URL('./serve.ts', import.meta.url))],
      outfile: BUNDLE,
      bundle: true,
      packages: 'external',
      format: 'esm',
      platform: 'node',
      target: 'es2025',
      logLevel: 'error',
    });
    this._folder = await mkdtemp(join(tmpdir(), 'leyyo-chunked-bench-'));
    await mkdir(join(this._folder, 'buckets'));
    // Without the flags of this process (a loader, source maps): a plain start, as in production.
    const child = fork(BUNDLE, {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DEPLOY_ENV: 'production',
        BENCH_ROOT: this._folder,
        BENCH_STORE: this._setup.store,
        BENCH_TARGET: this._setup.target,
        // The bench has no security package; its routes are open on purpose.
        SERVER_SHOULD_CLOSE_UNSECURED_ROUTES: 'false',
      },
    });
    this._child = child;
    this._port = (await this._told<{ port: number }>()).port;
    await this._upload(2);
    await this._upload(2);
    await this._ask('clear');
  }

  /** Stops the server and removes its folder. */
  async stop(): Promise<void> {
    const child = this._child;
    if (child !== undefined) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.send('close');
      await exited;
    }
    this._uploads.destroy();
    this._smalls.destroy();
    await rm(this._folder, { recursive: true, force: true });
  }

  /** The round of a number: one upload of the chunks, measured; run once, read by every row. */
  round(index: number): Promise<BenchRound> {
    let round = this._rounds.get(index);
    if (round === undefined) {
      // One after the other: two rounds at once would measure each other.
      const before = this._rounds.get(index - 1) ?? Promise.resolve();
      round = before.then(() => this._measure());
      this._rounds.set(index, round);
    }
    return round;
  }

  /** The median of a value over the rounds run so far. */
  async median(value: (round: BenchRound) => number): Promise<number> {
    const rounds = await Promise.all(this._rounds.values());
    const sorted = rounds.map(value).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  }

  private async _measure(): Promise<BenchRound> {
    const state = { isOver: false, waitMaxMs: 0 };
    const before = await this._ask<Mark>('mark');
    const asking = this._askSmall(state);
    const started = performance.now();
    await this._upload(this._chunks);
    const wallMs = performance.now() - started;
    state.isOver = true;
    await asking;
    const after = await this._ask<Mark>('mark');
    await this._ask('clear');
    const perChunk = (us: number): number => us / 1000 / this._chunks;
    return {
      wallMs: wallMs / this._chunks,
      cpuMs: perChunk(after.cpuUs - before.cpuUs),
      systemMs: perChunk(after.systemUs - before.systemUs),
      mainThreadMs: perChunk(after.mainThreadUs - before.mainThreadUs),
      waitMaxMs: state.waitMaxMs,
      loopMaxMs: after.loopMaxMs,
      rssMiB: after.rssBytes / (1024 * 1024),
    };
  }

  /** Asks the small request on a connection of its own until the upload is over. */
  private async _askSmall(state: { isOver: boolean; waitMaxMs: number }): Promise<void> {
    while (!state.isOver) {
      const started = performance.now();
      await this._call('GET', '/videos/small', {}, undefined, this._smalls);
      state.waitMaxMs = Math.max(state.waitMaxMs, performance.now() - started);
      await sleep(SMALL_EVERY_MS);
    }
  }

  /** A tus upload: the creation, then a PATCH per chunk; the last one completes it. */
  private async _upload(chunks: number): Promise<void> {
    const text = (value: string): string => Buffer.from(value).toString('base64');
    const created = await this._call('POST', '/videos/chunked', {
      ...TUS,
      'Upload-Length': String(chunks * CHUNK_BYTES),
      'Upload-Metadata': `filename ${text('ride.mp4')},filetype ${text('video/mp4')}`,
    });
    const location = new URL(created.headers.location ?? '', 'http://127.0.0.1').pathname;
    for (let index = 0; index < chunks; index++) {
      const answer = await this._call(
        'PATCH',
        location,
        {
          ...TUS,
          'Upload-Offset': String(index * CHUNK_BYTES),
          'Content-Type': 'application/offset+octet-stream',
          'Content-Length': String(CHUNK_BYTES),
        },
        this._chunk,
      );
      if (created.status !== 201 || (answer.status !== 204 && answer.status !== 200)) {
        // A bench that measures refusals measures nothing: the rounds stop here.
        throw new DeveloperError(
          'leyyo.file.chunked.files.bench-refused',
          'The server of the bench refused an upload',
          { created: created.status, chunk: answer.status, fix: 'npm run build, then the bench.' },
        );
      }
    }
  }

  private _call(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: Uint8Array,
    agent: Agent = this._uploads,
  ): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const call = request(
        { host: '127.0.0.1', port: this._port, method, path, headers, agent },
        (answer) => {
          answer.resume();
          answer.once('end', () => {
            resolve({ status: answer.statusCode ?? 0, headers: answer.headers });
          });
        },
      );
      call.once('error', reject);
      call.end(body);
    });
  }

  /** Sends a message to the server and waits for its answer. */
  private _ask<T>(message: 'mark' | 'clear'): Promise<T> {
    const told = this._told<T>();
    this._child?.send(message);
    return told;
  }

  private _told<T>(): Promise<T> {
    return new Promise((resolve) => {
      this._child?.once('message', (message) => {
        resolve(message as T);
      });
    });
  }
}
