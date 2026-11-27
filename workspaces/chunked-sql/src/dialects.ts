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
   * The statement that adds a column to a table made before it; `IF NOT EXISTS` where the
   * database has it, so a pod that added it in the meantime is no failure.
   */
  readonly addColumn: (table: string, column: string, type: string) => string;
}

const MARKER = /\{(\d+)\}/g;

/** Bytes as `Uint8Array`, whatever the library gives (`Buffer` is one). */
const asBytes = (value: unknown): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(0);

/** 64 MiB: a practical ceiling of one row, far below the limits of the databases. */
const MAX_ROW_BYTES = 67_108_864;

/**
 * PostgreSQL and the databases that speak it (CockroachDB, YugabyteDB). A chunk is a `BYTEA`
 * (1 GiB at most in PostgreSQL; CockroachDB advises rows below 64 MiB).
 */
const postgres: Dialect = {
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '$$$1'), params: [...values] }),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    'CREATE TABLE IF NOT EXISTS chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
      'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes BIGINT NOT NULL, ' +
      'offset_bytes BIGINT NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
      'created_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, claimed_until_ms BIGINT, ' +
      'last_start_bytes BIGINT, last_digest TEXT, answer TEXT)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
    'CREATE TABLE IF NOT EXISTS chunked_upload_parts (upload_id TEXT NOT NULL, ' +
      'start_bytes BIGINT NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
  ],
  /** `ADD COLUMN IF NOT EXISTS`: a column another pod added in the meantime is no failure. */
  addColumn: (table, column, type) =>
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`,
};

/** SQLite: numbered placeholders (`?N`), a chunk is a `BLOB` (1 GB by default at most). */
const sqlite: Dialect = {
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?$1'), params: [...values] }),
  bytesOf: asBytes,
  maxChunkBytes: MAX_ROW_BYTES,
  ddl: [
    'CREATE TABLE IF NOT EXISTS chunked_uploads (id TEXT PRIMARY KEY, uploader TEXT NOT NULL, ' +
      'route TEXT NOT NULL, owner TEXT, caller_key TEXT NOT NULL, length_bytes INTEGER NOT NULL, ' +
      'offset_bytes INTEGER NOT NULL, metadata TEXT NOT NULL, raw_metadata TEXT, state TEXT NOT NULL, ' +
      'created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, claimed_until_ms INTEGER, ' +
      'last_start_bytes INTEGER, last_digest TEXT, answer TEXT)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_expires ON chunked_uploads (expires_at_ms)',
    'CREATE INDEX IF NOT EXISTS ix_chunked_uploads_caller ON chunked_uploads (caller_key, state)',
    'CREATE TABLE IF NOT EXISTS chunked_upload_parts (upload_id TEXT NOT NULL, ' +
      'start_bytes INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (upload_id, start_bytes))',
  ],
  /**
   * SQLite has no `ADD COLUMN IF NOT EXISTS`: a column another pod added fails as a duplicate,
   * and the store reads it as done.
   */
  addColumn: (table, column, type) => `ALTER TABLE ${table} ADD COLUMN ${column} ${type}`,
};

/** The dialects by the `tech` of a connection. */
export const DIALECTS: Readonly<Record<string, Dialect>> = {
  postgres,
  cockroachdb: postgres,
  yugabytedb: postgres,
  sqlite,
};
