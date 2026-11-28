import type { SqlParams } from '@leyyo/sql';

/**
 * What differs between the databases. Statements are written once with `{n}` for the n-th value
 * (from 1); `render` turns them into the database's own placeholders.
 */
export interface Dialect {
  /** The statement with the database's placeholders, and its parameters. */
  readonly render: (sql: string, values: readonly unknown[]) => { sql: string; params: SqlParams };
  /** The bytes of a chunk column as the store hands them on. */
  readonly bytesOf: (value: unknown) => Uint8Array;
  /** The largest chunk the store keeps in one row of this database. */
  readonly maxChunkBytes: number;
  /** The statements that create the tables when they are missing. */
  readonly ddl: readonly string[];
  /**
   * The statement that adds a long text column to a table made before it; a statement that does
   * nothing when the column is there where the database has one, so a pod that added it in the
   * meantime is no failure.
   */
  readonly addColumn: (table: string, column: string) => string;
  /** What follows the `ORDER BY` of a statement to keep its first `count` rows. */
  readonly limit: (count: number) => string;
  /**
   * Whether the database gives the column names in upper case (Oracle) and long columns as
   * objects read on their connection (LOBs): rows are then read in a transaction, their LOBs
   * read before it ends, and the names given in lower case.
   */
  readonly hasLobs: boolean;
}

const MARKER = /\{(\d+)\}/g;

/** Bytes as `Uint8Array`, whatever the library gives (`Buffer` is one). */
const asBytes = (value: unknown): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(0);

/**
 * A value as a library binds it: `Buffer` for bytes, which mssql and oracledb read as binary
 * (they take no plain `Uint8Array`).
 */
const bindable = (value: unknown): unknown =>
  value instanceof Uint8Array && !Buffer.isBuffer(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : value;

/**
 * Positional placeholders (`?` of MySQL, `:1` of Oracle), which bind by their place, not by
 * their number: a value written twice is bound twice.
 */
const positional =
  (mark: (place: number) => string) =>
  (sql: string, values: readonly unknown[]): { sql: string; params: SqlParams } => {
    const params: unknown[] = [];
    const text = sql.replace(MARKER, (_, n: string) => {
      params.push(bindable(values[Number(n) - 1]));
      return mark(params.length);
    });
    return { sql: text, params };
  };

/** `LIMIT n`: PostgreSQL, SQLite, MySQL. */
const limitClause = (count: number): string => `LIMIT ${String(Math.trunc(count))}`;

/** `FETCH NEXT n ROWS ONLY`: SQL Server (2012 on) and Oracle (12c on), after the `ORDER BY`. */
const fetchClause = (count: number): string =>
  `OFFSET 0 ROWS FETCH NEXT ${String(Math.trunc(count))} ROWS ONLY`;

/** 64 MiB: a practical ceiling of one row, far below the limits of the databases. */
const MAX_ROW_BYTES = 67_108_864;

/**
 * PostgreSQL and the databases that speak it (CockroachDB, YugabyteDB). A chunk is a `BYTEA`
 * (1 GiB at most in PostgreSQL; CockroachDB advises rows below 64 MiB).
 */
const postgres: Dialect = {
  /** `$1`, `$2`: a value written twice is the same parameter. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '$$$1'), params: [...values] }),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    'CREATE TABLE IF NOT EXISTS chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
      'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes BIGINT NOT NULL, ' +
      'offset_bytes BIGINT NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
      'created_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, claimed_until_ms BIGINT, ' +
      'last_start_bytes BIGINT, last_digest TEXT, answer TEXT, multipart TEXT)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
    'CREATE TABLE IF NOT EXISTS chunked_upload_parts (upload_id TEXT NOT NULL, ' +
      'start_bytes BIGINT NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
    'CREATE TABLE IF NOT EXISTS chunked_upload_bucket_parts (upload_id TEXT NOT NULL, ' +
      'part_number BIGINT NOT NULL, etag TEXT NOT NULL, size_bytes BIGINT NOT NULL, ' +
      'end_bytes BIGINT NOT NULL, PRIMARY KEY (upload_id, part_number))',
  ],
  /** `ADD COLUMN IF NOT EXISTS`: a column another pod added in the meantime is no failure. */
  addColumn: (table, column) => `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} TEXT`,
  limit: limitClause,
  hasLobs: false,
};

/** SQLite: numbered placeholders (`?N`), a chunk is a `BLOB` (1 GB by default at most). */
const sqlite: Dialect = {
  /** `?1`, `?2`: a value written twice is the same parameter. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?$1'), params: [...values] }),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    'CREATE TABLE IF NOT EXISTS chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
      'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes INTEGER NOT NULL, ' +
      'offset_bytes INTEGER NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
      'created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, claimed_until_ms INTEGER, ' +
      'last_start_bytes INTEGER, last_digest TEXT, answer TEXT, multipart TEXT)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
    'CREATE TABLE IF NOT EXISTS chunked_upload_parts (upload_id TEXT NOT NULL, ' +
      'start_bytes INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
    'CREATE TABLE IF NOT EXISTS chunked_upload_bucket_parts (upload_id TEXT NOT NULL, ' +
      'part_number INTEGER NOT NULL, etag TEXT NOT NULL, size_bytes INTEGER NOT NULL, ' +
      'end_bytes INTEGER NOT NULL, PRIMARY KEY (upload_id, part_number))',
  ],
  /**
   * SQLite has no `ADD COLUMN IF NOT EXISTS`: a column another pod added fails as a duplicate,
   * and the store reads it as done.
   */
  addColumn: (table, column) => `ALTER TABLE ${table} ADD COLUMN ${column} TEXT`,
  limit: limitClause,
  hasLobs: false,
};

/** The tables of MySQL and TiDB: keys as `VARCHAR` (a `TEXT` column takes no plain index). */
const MYSQL_DDL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS chunked_uploads (id VARCHAR(64) NOT NULL PRIMARY KEY, ' +
    'uploader VARCHAR(255) NOT NULL, route VARCHAR(255) NOT NULL, owner VARCHAR(255), ' +
    'caller_key VARCHAR(255) NOT NULL, length_bytes BIGINT NOT NULL, offset_bytes BIGINT NOT NULL, ' +
    'metadata LONGTEXT NOT NULL, raw_metadata LONGTEXT, state VARCHAR(16) NOT NULL, ' +
    'created_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, claimed_until_ms BIGINT, ' +
    'last_start_bytes BIGINT, last_digest VARCHAR(128), answer LONGTEXT, multipart LONGTEXT, ' +
    'INDEX ix_chunked_uploads_expires (expires_at_ms), ' +
    'INDEX ix_chunked_uploads_caller (caller_key, state))',
  'CREATE TABLE IF NOT EXISTS chunked_upload_parts (upload_id VARCHAR(64) NOT NULL, ' +
    'start_bytes BIGINT NOT NULL, data LONGBLOB NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
  'CREATE TABLE IF NOT EXISTS chunked_upload_bucket_parts (upload_id VARCHAR(64) NOT NULL, ' +
    'part_number BIGINT NOT NULL, etag VARCHAR(255) NOT NULL, size_bytes BIGINT NOT NULL, ' +
    'end_bytes BIGINT NOT NULL, PRIMARY KEY (upload_id, part_number))',
];

/**
 * MySQL and MariaDB: `?` placeholders, a chunk is a `LONGBLOB`. A statement must fit in
 * `max_allowed_packet` (64 MiB by default in MySQL 8, 16 MiB in MariaDB), so a chunk keeps
 * below 16 MiB with room for the statement.
 */
const mysql: Dialect = {
  render: positional(() => '?'),
  bytesOf: asBytes,
  maxChunkBytes: 16_711_680,
  ddl: MYSQL_DDL,
  /**
   * MySQL has no `ADD COLUMN IF NOT EXISTS`: a column another pod added fails as a duplicate,
   * and the store reads it as done.
   */
  addColumn: (table, column) => `ALTER TABLE ${table} ADD COLUMN ${column} LONGTEXT`,
  limit: limitClause,
  hasLobs: false,
};

/**
 * TiDB: the statements of MySQL; one row is at most `txn-entry-size-limit` (6 MiB by default),
 * so a chunk keeps below it.
 */
const tidb: Dialect = { ...mysql, maxChunkBytes: 6_225_920 };

/** Runs a statement unless `exists` finds what it makes (SQL Server has no `IF NOT EXISTS`). */
const unless = (exists: string, statement: string): string =>
  `IF NOT EXISTS (${exists}) ${statement}`;

/** The `sys.indexes` row of an index of a table. */
const indexOf = (table: string, index: string): string =>
  `SELECT 1 FROM sys.indexes WHERE name = N'${index}' AND object_id = OBJECT_ID(N'${table}')`;

/**
 * SQL Server: named placeholders (`@p0` for the first value of an array), a chunk is a
 * `VARBINARY(MAX)` (2 GB at most).
 */
const mssql: Dialect = {
  /** `@p0`, `@p1` (from the first value): named, so a value written twice is bound once. */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, (_, n: string) => `@p${String(Number(n) - 1)}`),
    params: values.map(bindable),
  }),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    unless(
      "SELECT 1 FROM sys.tables WHERE name = N'chunked_uploads'",
      'CREATE TABLE chunked_uploads (id NVARCHAR(64) NOT NULL PRIMARY KEY, ' +
        'uploader NVARCHAR(255) NOT NULL, route NVARCHAR(255) NOT NULL, owner NVARCHAR(255), ' +
        'caller_key NVARCHAR(255) NOT NULL, length_bytes BIGINT NOT NULL, ' +
        'offset_bytes BIGINT NOT NULL, metadata NVARCHAR(MAX) NOT NULL, raw_metadata NVARCHAR(MAX), ' +
        'state NVARCHAR(16) NOT NULL, created_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, ' +
        'claimed_until_ms BIGINT, last_start_bytes BIGINT, last_digest NVARCHAR(128), ' +
        'answer NVARCHAR(MAX), multipart NVARCHAR(MAX))',
    ),
    unless(
      indexOf('chunked_uploads', 'ix_chunked_uploads_expires'),
      'CREATE INDEX ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
    ),
    unless(
      indexOf('chunked_uploads', 'ix_chunked_uploads_caller'),
      'CREATE INDEX ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
    ),
    unless(
      "SELECT 1 FROM sys.tables WHERE name = N'chunked_upload_parts'",
      'CREATE TABLE chunked_upload_parts (upload_id NVARCHAR(64) NOT NULL, ' +
        'start_bytes BIGINT NOT NULL, data VARBINARY(MAX) NOT NULL, ' +
        'PRIMARY KEY (upload_id, start_bytes))',
    ),
    unless(
      "SELECT 1 FROM sys.tables WHERE name = N'chunked_upload_bucket_parts'",
      'CREATE TABLE chunked_upload_bucket_parts (upload_id NVARCHAR(64) NOT NULL, ' +
        'part_number BIGINT NOT NULL, etag NVARCHAR(255) NOT NULL, size_bytes BIGINT NOT NULL, ' +
        'end_bytes BIGINT NOT NULL, PRIMARY KEY (upload_id, part_number))',
    ),
  ],
  /** Adds the column only when `COL_LENGTH` finds none, so it runs twice without failing. */
  addColumn: (table, column) =>
    `IF COL_LENGTH(N'${table}', N'${column}') IS NULL ALTER TABLE ${table} ADD ${column} NVARCHAR(MAX)`,
  limit: fetchClause,
  hasLobs: false,
};

/**
 * A DDL statement of Oracle that is no failure when what it makes is there: the errors in
 * `ignored` (`-955` a name in use, `-1408` columns indexed already, `-1430` a column there).
 */
const oracleOnce = (statement: string, ignored: readonly number[]): string =>
  `BEGIN EXECUTE IMMEDIATE '${statement}'; EXCEPTION WHEN OTHERS THEN ` +
  `IF SQLCODE NOT IN (${ignored.join(', ')}) THEN RAISE; END IF; END;`;

/**
 * Oracle (12c on): positional placeholders (`:1`), a chunk is a `BLOB`, texts are `CLOB`s, read
 * on their connection (`hasLobs`).
 */
const oracle: Dialect = {
  render: positional((place) => `:${String(place)}`),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    oracleOnce(
      'CREATE TABLE chunked_uploads (id VARCHAR2(64) NOT NULL PRIMARY KEY, ' +
        'uploader VARCHAR2(255) NOT NULL, route VARCHAR2(255) NOT NULL, owner VARCHAR2(255), ' +
        'caller_key VARCHAR2(255) NOT NULL, length_bytes NUMBER(19) NOT NULL, ' +
        'offset_bytes NUMBER(19) NOT NULL, metadata CLOB NOT NULL, raw_metadata CLOB, ' +
        'state VARCHAR2(16) NOT NULL, created_at_ms NUMBER(19) NOT NULL, ' +
        'expires_at_ms NUMBER(19) NOT NULL, claimed_until_ms NUMBER(19), ' +
        'last_start_bytes NUMBER(19), last_digest VARCHAR2(128), answer CLOB, multipart CLOB)',
      [-955],
    ),
    oracleOnce(
      'CREATE INDEX ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
      [-955, -1408],
    ),
    oracleOnce(
      'CREATE INDEX ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
      [-955, -1408],
    ),
    oracleOnce(
      'CREATE TABLE chunked_upload_parts (upload_id VARCHAR2(64) NOT NULL, ' +
        'start_bytes NUMBER(19) NOT NULL, data BLOB NOT NULL, ' +
        'PRIMARY KEY (upload_id, start_bytes))',
      [-955],
    ),
    oracleOnce(
      'CREATE TABLE chunked_upload_bucket_parts (upload_id VARCHAR2(64) NOT NULL, ' +
        'part_number NUMBER(19) NOT NULL, etag VARCHAR2(255) NOT NULL, ' +
        'size_bytes NUMBER(19) NOT NULL, end_bytes NUMBER(19) NOT NULL, ' +
        'PRIMARY KEY (upload_id, part_number))',
      [-955],
    ),
  ],
  /** `ADD (column CLOB)`; a column there already (`-1430`) is no failure. */
  addColumn: (table, column) => oracleOnce(`ALTER TABLE ${table} ADD (${column} CLOB)`, [-1430]),
  limit: fetchClause,
  hasLobs: true,
};

/** The dialects by the `tech` of a connection. */
export const DIALECTS: Readonly<Record<string, Dialect>> = {
  postgres,
  cockroachdb: postgres,
  yugabytedb: postgres,
  sqlite,
  mysql,
  tidb,
  mssql,
  oracle,
};
