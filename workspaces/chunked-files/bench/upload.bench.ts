import { afterAll, beforeAll, describe, test } from 'vitest';
import { BenchServer, type BenchRound, type BenchSetup } from './fixtures/bench-server.ts';

/** The chunks of one upload: 24 of 8 MiB, 192 MiB. */
const CHUNKS = 24;
/** Every round is a whole upload: few rounds, the first one not counted. */
const ROUNDS = { time: 0, iterations: 7, warmupTime: 0, warmupIterations: 1 } as const;

/** A row of a table: a value of the rounds, read as the duration of the bench. */
const rowOf = (server: BenchServer, value: (round: BenchRound) => number) => {
  let index = 0;
  return async (): Promise<{ overriddenDuration: number }> => {
    const round = await server.round(index++);
    return { overriddenDuration: value(round) };
  };
};

/** The server of a setup, started before the benches of a `describe` and stopped after them. */
const serverOf = (setup: BenchSetup): BenchServer => {
  const server = new BenchServer(setup, CHUNKS);
  beforeAll(() => server.start(), 120_000);
  afterAll(async () => {
    // Under the table: the numbers no row shows (the tables print `ms`; the reporter has no other unit).
    const median = (value: (round: BenchRound) => number): Promise<number> => server.median(value);
    process.stderr.write(
      `  ${setup.store} store, ${setup.target === 'fs' ? 'folder bucket' : 'no bucket'}: ` +
        `per chunk ${(await median((r) => r.cpuMs)).toFixed(1)} ms of processor ` +
        `(system ${(await median((r) => r.systemMs)).toFixed(1)}, ` +
        `main thread ${(await median((r) => r.mainThreadMs)).toFixed(1)}), ` +
        `RSS ${(await median((r) => r.rssMiB)).toFixed(0)} MiB, load ${BenchServer.load}\n`,
    );
    await server.stop();
  });
  return server;
};

describe.skipIf(!BenchServer.isBuilt)(
  `a tus upload of ${String(CHUNKS)} chunks of 8 MiB through @leyyo/server over node:http on the loopback, the built packages in a process of their own: ChunkedFiles and a BucketFs bucket (the large-upload sample); every row in ms`,
  () => {
    const server = serverOf({ store: 'files', target: 'fs' });

    test('a chunk', async ({ bench }) => {
      await bench.compare(
        bench(
          'time per chunk',
          rowOf(server, (r) => r.wallMs),
        ),
        bench(
          'processor time of the server per chunk (every thread)',
          rowOf(server, (r) => r.cpuMs),
        ),
        bench(
          'longest wait of a small request while the upload runs',
          rowOf(server, (r) => r.waitMaxMs),
        ),
        bench(
          'longest delay of the event loop',
          rowOf(server, (r) => r.loopMaxMs),
        ),
        ROUNDS,
      );
    });
  },
);

describe.skipIf(!BenchServer.isBuilt)(
  'where the processor time of a chunk goes: the same upload without the bucket (a temp file) and without the folder store (memory); ms per chunk',
  () => {
    const noBucket = serverOf({ store: 'files', target: 'path' });
    const noFolder = serverOf({ store: 'memory', target: 'fs' });

    test('processor time per chunk', async ({ bench }) => {
      await bench.compare(
        bench(
          'ChunkedFiles, no bucket',
          rowOf(noBucket, (r) => r.cpuMs),
        ),
        bench(
          'memory store, BucketFs bucket',
          rowOf(noFolder, (r) => r.cpuMs),
        ),
        ROUNDS,
      );
    });
  },
);
