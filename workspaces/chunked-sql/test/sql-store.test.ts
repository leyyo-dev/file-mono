import { afterAll, afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { sqls, type SqlBase } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { NewsqlTidb } from '@leyyo/newsql-tidb';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { BucketMemory } from '@leyyo/bucket/testing';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import { sqlChunkStore } from '@leyyo/file-chunked-sql';
import { NodeHttpProvider } from '@leyyo/server-node';
import { DIALECTS, type Dialect } from '../src/dialects.ts';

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

// SQLite with the finished files in a memory bucket, whose multipart uploads take native parts.
chunkedUploadSuite('sql store on sqlite, memory bucket', {
  server,
  uploader: async (name: string, options: ChunkedUploaderOptions) => {
    const setup = ChunkedUploader.create(name)
      .store(sqlChunkStore(await sqlite(), { shouldCreateTables: true }))
      .options(options);
    if (name === 'main') {
      const bucket = BucketMemory.create('chunked-sql-memory').configure({}).attach();
      await bucket.connect();
      setup.target(bucket);
    }
    return setup.attach();
  },
});

chunkStoreSuite('sql store on sqlite', {
  store: async () => sqlChunkStore(await sqlite(), { shouldCreateTables: true }),
});

// PostgreSQL of the leyyo catalog (ly-postgres) runs when SQL_POSTGRES_HOST is set (dsr.7.1).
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
            port: Number(process.env['SQL_POSTGRES_PORT'] ?? '35432'),
            database: process.env['SQL_POSTGRES_DATABASE'] ?? 'postgres',
            user: process.env['SQL_POSTGRES_USER'] ?? 'postgres',
            password: process.env['SQL_POSTGRES_PASSWORD'] ?? '',
          })
          .attach();
        await pg.connect();
        await pg.execute('DROP TABLE IF EXISTS chunked_upload_bucket_parts');
        await pg.execute('DROP TABLE IF EXISTS chunked_upload_parts');
        await pg.execute('DROP TABLE IF EXISTS chunked_uploads');
        // chunked_uploads as the first version made it: the store adds the answer and multipart
        // columns.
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
  chunkStoreSuite('sql store on postgres', {
    store: () => {
      assert.ok(pg !== undefined, 'the upload suite connects first');
      return Promise.resolve(sqlChunkStore(pg, { shouldCreateTables: true }));
    },
  });
}

/** The tables of a store, dropped so each run starts from none. */
const TABLES = ['chunked_upload_bucket_parts', 'chunked_upload_parts', 'chunked_uploads'] as const;

/**
 * Runs the suite on a server of the leyyo catalog when its host key is set (`dsr.7.1`): one
 * connection for the whole suite, its tables dropped first and made by the store.
 */
function serverSuite(
  label: string,
  hostKey: string,
  connect: (host: string) => SqlBase,
  drop: (table: string) => string,
): void {
  const host = process.env[hostKey];
  if (host === undefined || host === '') {
    return;
  }
  let db: SqlBase | undefined;
  /** The connection of the suite, its tables dropped on the first use. */
  const connected = async (): Promise<SqlBase> => {
    if (db === undefined) {
      db = connect(host);
      await db.connect();
      for (const table of TABLES) {
        await db.execute(drop(table));
      }
    }
    return db;
  };
  chunkedUploadSuite(label, {
    server,
    uploader: async (name: string, options: ChunkedUploaderOptions) =>
      ChunkedUploader.create(name)
        .store(sqlChunkStore(await connected(), { shouldCreateTables: true }))
        .options(options)
        .attach(),
  });
  chunkStoreSuite(label, {
    store: async () => sqlChunkStore(await connected(), { shouldCreateTables: true }),
  });
  describe(`${label}: the largest chunk`, () => {
    test('[file-t137] a chunk of maxChunkBytes is appended in one row and read back whole', async () => {
      const store = sqlChunkStore(await connected(), { shouldCreateTables: true });
      await store.open();
      const size = store.maxChunkBytes;
      const now = Date.now();
      const id = `largest-${String(now)}`;
      await store.create({
        id,
        uploader: 'main',
        route: 'R.m',
        callerKey: 'ip:1',
        lengthBytes: size,
        offsetBytes: 0,
        metadata: {},
        state: 'uploading',
        createdAtMs: now,
        expiresAtMs: now + 60_000,
      });
      const bytes = Buffer.alloc(size, 7);
      const written = await store.append(id, {
        startBytes: 0,
        bytes,
        digest: 'largest',
        expiresAtMs: now + 60_000,
      });
      assert.equal(written, true);
      let read = 0;
      for await (const chunk of store.chunks(id)) {
        read += chunk.byteLength;
        assert.equal(chunk[chunk.byteLength - 1], 7);
      }
      assert.equal(read, size);
      await store.remove(id);
    }, 120_000);
  });
}

const env = (key: string, fallback: string): string => process.env[key] ?? fallback;

// MySQL of the leyyo catalog (ly-mysql) when SQL_MYSQL_HOST is set.
serverSuite(
  'sql store on mysql',
  'SQL_MYSQL_HOST',
  (host) =>
    SqlMysql.create('chunked-mysql')
      .configure({
        host,
        port: Number(env('SQL_MYSQL_PORT', '33306')),
        database: env('SQL_MYSQL_DATABASE', 'leyyo_test'),
        user: env('SQL_MYSQL_USER', 'root'),
        password: env('SQL_MYSQL_PASSWORD', ''),
      })
      .attach(),
  (table) => `DROP TABLE IF EXISTS ${table}`,
);

// TiDB of the leyyo catalog (ly-tidb) when NEWSQL_TIDB_HOST is set: its own driver, so the
// store takes TiDB's dialect and its largest chunk (a row within txn-entry-size-limit).
serverSuite(
  'sql store on tidb',
  'NEWSQL_TIDB_HOST',
  (host) =>
    NewsqlTidb.create('chunked-tidb')
      .configure({
        host,
        port: Number(env('NEWSQL_TIDB_PORT', '34000')),
        database: env('NEWSQL_TIDB_DATABASE', 'test'),
        user: env('NEWSQL_TIDB_USER', 'root'),
        password: env('NEWSQL_TIDB_PASSWORD', ''),
      })
      .attach(),
  (table) => `DROP TABLE IF EXISTS ${table}`,
);

// SQL Server of the leyyo catalog (ly-mssql) when SQL_MSSQL_HOST is set.
serverSuite(
  'sql store on mssql',
  'SQL_MSSQL_HOST',
  (host) =>
    SqlMssql.create('chunked-mssql')
      .configure({
        host,
        port: Number(env('SQL_MSSQL_PORT', '31433')),
        database: env('SQL_MSSQL_DATABASE', 'master'),
        user: env('SQL_MSSQL_USER', 'sa'),
        password: env('SQL_MSSQL_PASSWORD', ''),
      })
      // The container's certificate is its own.
      .native({ options: { trustServerCertificate: true } })
      .attach(),
  (table) => `DROP TABLE IF EXISTS ${table}`,
);

// Oracle of the leyyo catalog (ly-oracle) when SQL_ORACLE_HOST is set.
serverSuite(
  'sql store on oracle',
  'SQL_ORACLE_HOST',
  (host) =>
    SqlOracle.create('chunked-oracle')
      .configure({
        host,
        port: Number(env('SQL_ORACLE_PORT', '31521')),
        database: env('SQL_ORACLE_DATABASE', 'FREEPDB1'),
        user: env('SQL_ORACLE_USER', 'leyyo'),
        password: env('SQL_ORACLE_PASSWORD', ''),
      })
      .attach(),
  (table) =>
    `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${table} PURGE'; EXCEPTION WHEN OTHERS THEN ` +
    'IF SQLCODE != -942 THEN RAISE; END IF; END;',
);

describe('dialects', () => {
  /** The dialect of a database, which must have one. */
  const dialectOf = (tech: string): Dialect => {
    const dialect = DIALECTS[tech];
    assert.ok(dialect !== undefined, tech);
    return dialect;
  };

  test('[file-t127] each database gets its own placeholders: a value written twice is bound twice where they bind by place', () => {
    const sql = 'UPDATE t SET a = {1}, b = {2} WHERE b = {2} AND c = {3}';
    const bytes = new Uint8Array([1, 2]);
    const values = ['x', 7, bytes];
    const of = (tech: string) => dialectOf(tech).render(sql, values);
    assert.deepEqual(of('postgres'), {
      sql: 'UPDATE t SET a = $1, b = $2 WHERE b = $2 AND c = $3',
      params: values,
    });
    assert.deepEqual(of('sqlite').sql, 'UPDATE t SET a = ?1, b = ?2 WHERE b = ?2 AND c = ?3');
    const mysql = of('mysql');
    assert.equal(mysql.sql, 'UPDATE t SET a = ?, b = ? WHERE b = ? AND c = ?');
    assert.deepEqual(mysql.params, ['x', 7, 7, Buffer.from(bytes)]);
    const oracle = of('oracle');
    assert.equal(oracle.sql, 'UPDATE t SET a = :1, b = :2 WHERE b = :3 AND c = :4');
    assert.deepEqual(oracle.params, ['x', 7, 7, Buffer.from(bytes)]);
    // mssql and oracledb bind bytes only as a Buffer.
    assert.ok(Buffer.isBuffer((oracle.params as unknown[])[3]));
    const mssql = of('mssql');
    assert.equal(mssql.sql, 'UPDATE t SET a = @p0, b = @p1 WHERE b = @p1 AND c = @p2');
    assert.ok(Buffer.isBuffer((mssql.params as unknown[])[2]));
    assert.deepEqual(of('tidb'), mysql);
  });

  test('[file-t128] each database keeps its first rows, its largest chunk and its own way to add a column once', () => {
    const tail = (tech: string) => dialectOf(tech).limit(10);
    assert.equal(tail('postgres'), 'LIMIT 10');
    assert.equal(tail('mysql'), 'LIMIT 10');
    assert.equal(tail('mssql'), 'OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY');
    assert.equal(tail('oracle'), 'OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY');
    // A statement of MySQL must fit in max_allowed_packet (16 MiB in MariaDB); a row of TiDB in
    // txn-entry-size-limit (6 MiB).
    assert.ok(dialectOf('mysql').maxChunkBytes < 16_777_216);
    assert.ok(dialectOf('tidb').maxChunkBytes < 6_291_456);
    assert.equal(dialectOf('mssql').maxChunkBytes, dialectOf('postgres').maxChunkBytes);
    assert.match(dialectOf('mssql').addColumn('t', 'c'), /^IF COL_LENGTH\(N't', N'c'\) IS NULL/);
    assert.match(dialectOf('oracle').addColumn('t', 'c'), /ADD \(c CLOB\).*-1430/);
    // Only Oracle gives LOBs and upper-case names, read in a transaction.
    for (const [tech, dialect] of Object.entries(DIALECTS)) {
      assert.equal(dialect.hasLobs, tech === 'oracle', tech);
    }
    // Every table statement of SQL Server and Oracle runs again without failing.
    for (const statement of dialectOf('mssql').ddl) {
      assert.match(statement, /^IF NOT EXISTS \(SELECT 1 FROM sys\./);
    }
    for (const statement of dialectOf('oracle').ddl) {
      assert.match(
        statement,
        /^BEGIN EXECUTE IMMEDIATE '.*'; EXCEPTION WHEN OTHERS THEN IF SQLCODE NOT IN \(-955/,
      );
    }
  });
});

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
