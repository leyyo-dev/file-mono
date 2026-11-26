import { afterAll, afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { sqls, type SqlBase } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { chunkedUploadSuite } from '@leyyo/file-chunked/testing/suite';
import { sqlChunkStore } from '@leyyo/file-chunked-sql';
import { NodeHttpProvider } from '@leyyo/server-node';

afterAll(async () => {
  for (const db of sqls.list()) {
    await db.close();
  }
  sqls.$testReset();
});

let count = 0;

/** A new SQLite database in memory, open. */
const sqlite = async (): Promise<SqlBase> => {
  count++;
  const db = SqlSqlite.create(`chunked-${String(count)}`)
    .configure({ file: ':memory:' })
    .attach();
  await db.connect();
  return db;
};

const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

// SQLite runs in memory, so this suite always runs; the files go to temp files (no bucket).
chunkedUploadSuite('sql store on sqlite', {
  server,
  uploader: async (name: string, options: ChunkedUploaderOptions) =>
    ChunkedUploader.create(name)
      .store(sqlChunkStore(await sqlite(), { shouldCreateTables: true }))
      .options(options)
      .attach(),
});

// PostgreSQL of the container catalog (my-postgres) runs when SQL_POSTGRES_HOST is set (dsr.7.1).
const PG_HOST = process.env['SQL_POSTGRES_HOST'];
let pg: SqlBase | undefined;
if (PG_HOST !== undefined && PG_HOST !== '') {
  chunkedUploadSuite('sql store on postgres', {
    server,
    uploader: async (name: string, options: ChunkedUploaderOptions) => {
      if (pg === undefined) {
        pg = SqlPostgres.create('chunked-pg')
          .configure({
            host: PG_HOST,
            port: Number(process.env['SQL_POSTGRES_PORT'] ?? '5432'),
            database: process.env['SQL_POSTGRES_DATABASE'] ?? 'postgres',
            user: process.env['SQL_POSTGRES_USER'] ?? 'postgres',
            password: process.env['SQL_POSTGRES_PASSWORD'] ?? '',
          })
          .attach();
        await pg.connect();
        await pg.execute('DROP TABLE IF EXISTS chunked_upload_parts');
        await pg.execute('DROP TABLE IF EXISTS chunked_uploads');
      }
      return ChunkedUploader.create(name)
        .store(sqlChunkStore(pg, { shouldCreateTables: true }))
        .options(options)
        .attach();
    },
  });
}

describe('sqlChunkStore', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  test('[file-t31] a database without the tables stops the open, unless the store makes them', async () => {
    const db = await sqlite();
    const error = await testTool.rejectionOf(sqlChunkStore(db).open());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.file.chunked.sql.missing-table');
    await sqlChunkStore(db, { shouldCreateTables: true }).open();
    await sqlChunkStore(db).open();
    await db.close();
  });

  test('[file-t32] a name no connection has, or a value that is no connection, is a developer error', async () => {
    const missing = await testTool.rejectionOf(sqlChunkStore('nowhere').open());
    assert.equal((missing as DeveloperError).code, 'leyyo.file.chunked.sql.not-found');
    const wrong = await testTool.rejectionOf(sqlChunkStore({} as unknown as SqlBase).open());
    assert.equal((wrong as DeveloperError).code, 'leyyo.file.chunked.sql.wrong-kind');
  });

  test('[file-t33] a chunk written twice at one offset is kept once; the chunks come back in order', async () => {
    const store = sqlChunkStore(await sqlite(), { shouldCreateTables: true });
    await store.open();
    const now = Date.now();
    await store.create({
      id: 'u1',
      uploader: 'main',
      route: 'R.m',
      callerKey: 'ip:1',
      lengthBytes: 6,
      offsetBytes: 0,
      metadata: { filename: 'a.txt' },
      state: 'uploading',
      createdAtMs: now,
      expiresAtMs: now + 60_000,
    });
    const write = (start: number, text: string) => ({
      startBytes: start,
      bytes: Buffer.from(text),
      digest: text,
      expiresAtMs: now + 60_000,
    });
    const both = await Promise.all([
      store.append('u1', write(0, 'abc')),
      store.append('u1', write(0, 'xyz')),
    ]);
    assert.deepEqual(both.filter(Boolean).length, 1);
    assert.equal(await store.append('u1', write(3, 'def')), true);
    const parts: string[] = [];
    for await (const chunk of store.chunks('u1')) {
      parts.push(Buffer.from(chunk).toString());
    }
    assert.equal(parts.length, 2);
    assert.equal(parts[1], 'def');
    assert.equal(await store.claim('u1', now, now + 1000), true);
    assert.equal(await store.claim('u1', now, now + 1000), false);
    await store.finish('u1', now + 1000);
    assert.equal((await store.find('u1'))?.state, 'done');
    assert.deepEqual(await store.expired(now + 2000, 10), ['u1']);
    await store.remove('u1');
    assert.equal(await store.find('u1'), undefined);
  });
});
