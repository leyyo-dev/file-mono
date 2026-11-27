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
        // chunked_uploads as the first version made it: the store adds the answer column.
        await pg.execute(
          'CREATE TABLE chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
            'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes BIGINT NOT NULL, ' +
            'offset_bytes BIGINT NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
            'created_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, claimed_until_ms BIGINT, ' +
            'last_start_bytes BIGINT, last_digest TEXT)',
        );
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

  test('[file-t125] a table made before the answer column gains it when the store makes its tables, and a finished upload keeps its answer', async () => {
    const db = await sqlite();
    // chunked_uploads as the first version made it, with a row in it.
    await db.execute(
      'CREATE TABLE chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
        'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes INTEGER NOT NULL, ' +
        'offset_bytes INTEGER NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
        'created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, claimed_until_ms INTEGER, ' +
        'last_start_bytes INTEGER, last_digest TEXT)',
    );
    await db.execute(
      'CREATE TABLE chunked_upload_parts (upload_id TEXT NOT NULL, start_bytes INTEGER NOT NULL, ' +
        'data BLOB NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
    );
    const now = Date.now();
    await db.execute(
      'INSERT INTO chunked_uploads (id, uploader, route, caller_key, length_bytes, offset_bytes, ' +
        "metadata, state, created_at_ms, expires_at_ms) VALUES ('old', 'main', 'R.m', 'ip:1', 3, 3, " +
        "'{}', 'done', ?1, ?2)",
      [now, now + 60_000],
    );
    const lacking = await testTool.rejectionOf(sqlChunkStore(db).open());
    assert.equal((lacking as DeveloperError).code, 'leyyo.file.chunked.sql.missing-table');
    const store = sqlChunkStore(db, { shouldCreateTables: true });
    await store.open();
    // Twice: a column that is there already is no failure.
    await sqlChunkStore(db, { shouldCreateTables: true }).open();
    await sqlChunkStore(db).open();
    assert.equal((await store.find('old'))?.answer, undefined);
    await store.create({
      id: 'u2',
      uploader: 'main',
      route: 'R.m',
      callerKey: 'ip:1',
      lengthBytes: 3,
      offsetBytes: 0,
      metadata: {},
      state: 'uploading',
      createdAtMs: now,
      expiresAtMs: now + 60_000,
    });
    const write = { startBytes: 0, bytes: Buffer.from('abc'), digest: 'd', expiresAtMs: now + 1 };
    assert.equal(await store.append('u2', write), true);
    assert.equal(await store.claim('u2', now, now + 1000), true);
    const answer = {
      status: 200,
      headers: { 'Upload-Offset': '3' },
      body: JSON.stringify({ id: 'f1', name: 'a.txt' }),
    };
    await store.finish('u2', now + 1000, answer);
    const done = await store.find('u2');
    assert.ok(done !== undefined);
    assert.equal(done.state, 'done');
    assert.deepEqual(done.answer, answer);
    await db.close();
  });
});
