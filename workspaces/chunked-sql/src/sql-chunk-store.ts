import { container, DeveloperError, Token } from '@leyyo/core';
import type {
  ChunkPart,
  ChunkStore,
  ChunkWrite,
  ChunkedUploadAnswer,
  ChunkedUploadMultipart,
  ChunkedUploadRecord,
  ChunkedUploadState,
} from '@leyyo/file-chunked';
import { SqlBase, SqlDuplicateError, SqlQueryError, sqls, type SqlExecutor } from '@leyyo/sql';
import { DIALECTS, type Dialect } from './dialects.ts';

/** Options of `sqlChunkStore`. */
export interface SqlChunkStoreOptions {
  /**
   * Creates the tables and their indexes whenever the store opens. Without it a missing table
   * stops the start; the statements are in the README (`chunked_uploads`, `chunked_upload_parts`,
   * `chunked_upload_bucket_parts`).
   */
  readonly shouldCreateTables?: boolean;
}

/** A SQL connection, given by its name in `sqls`, a DI token or the object itself (`prv.6.3`). */
export type SqlRef = string | Token<SqlBase> | SqlBase;

/** Whether the value is a SQL connection. */
const isSql = (value: unknown): value is SqlBase => value instanceof SqlBase;

/** The columns of `chunked_uploads`, in the order `create` writes them. */
const COLUMNS = [
  'id',
  'uploader',
  'route',
  'owner',
  'caller_key',
  'length_bytes',
  'offset_bytes',
  'metadata',
  'raw_metadata',
  'state',
  'created_at_ms',
  'expires_at_ms',
  'claimed_until_ms',
  'last_start_bytes',
  'last_digest',
  'answer',
  'multipart',
] as const;

/** A long text column added after the first version of its table. */
interface AddedColumn {
  readonly table: string;
  readonly column: string;
}

/**
 * Columns added after the first version of the tables. `shouldCreateTables` adds them to tables
 * made before; without it, a table that lacks one stops the start like a missing table.
 */
const ADDED_COLUMNS: readonly AddedColumn[] = [
  { table: 'chunked_uploads', column: 'answer' },
  { table: 'chunked_uploads', column: 'multipart' },
];

type Row = Record<(typeof COLUMNS)[number], unknown>;

/** A number of a `BIGINT` column, which some libraries give as text. */
const numberOf = (value: unknown): number => Number(value);

/** An optional number. */
const optionalNumber = (value: unknown): number | undefined =>
  value === null || value === undefined ? undefined : Number(value);

/** An optional text. */
const optionalText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** A large object of oracledb (`Lob`), read on the connection that fetched it. */
interface LargeObject {
  getData(): Promise<unknown>;
}

/** Whether a value is a large object to read. */
const isLargeObject = (value: unknown): value is LargeObject =>
  typeof value === 'object' &&
  value !== null &&
  !(value instanceof Uint8Array) &&
  typeof (value as { getData?: unknown }).getData === 'function';

/** The rows of a statement. */
type Rows = readonly Record<string, unknown>[];

/**
 * The store of chunked uploads on a SQL connection of `@leyyo/sql`: the sessions in
 * `chunked_uploads`, the chunks in `chunked_upload_parts` (one row each, `BYTEA` / `BLOB`). A
 * chunk is appended in one transaction with the conditional move of the offset, so of two calls
 * at the same offset one wins and the other writes nothing.
 */
class SqlChunkStore implements ChunkStore {
  private readonly _ref: SqlRef;
  private readonly _shouldCreateTables: boolean;
  private _db: SqlBase | undefined;
  private _dialect: Dialect | undefined;

  constructor(ref: SqlRef, options: SqlChunkStoreOptions) {
    this._ref = ref;
    this._shouldCreateTables = options.shouldCreateTables ?? false;
  }

  get name(): string {
    return `sql:${this._db?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  get maxChunkBytes(): number {
    return this._connect().d.maxChunkBytes;
  }

  /**
   * Resolves the connection and makes or checks the tables.
   * @throws {DeveloperError} `leyyo.file.chunked.sql.not-found`, `.wrong-kind`,
   * `.unsupported-database`, `.missing-table`.
   */
  async open(): Promise<void> {
    const { db, d } = this._connect();
    if (this._shouldCreateTables) {
      for (const statement of d.ddl) {
        await db.execute(statement);
      }
      for (const added of ADDED_COLUMNS) {
        await this._addColumn(db, d, added);
      }
      return;
    }
    try {
      await this._run(db, `SELECT ${COLUMNS.join(', ')} FROM chunked_uploads WHERE 1 = 0`, []);
      await this._run(
        db,
        'SELECT upload_id, start_bytes, data FROM chunked_upload_parts WHERE 1 = 0',
        [],
      );
      await this._run(
        db,
        'SELECT upload_id, part_number, etag, size_bytes, end_bytes FROM chunked_upload_bucket_parts WHERE 1 = 0',
        [],
      );
    } catch (e) {
      if (e instanceof SqlQueryError) {
        throw DeveloperError.from(e, 'The tables of chunked uploads are missing or lack columns', {
          $code: 'leyyo.file.chunked.sql.missing-table',
          database: db.name,
          hint: 'The store reads and writes chunked_uploads, chunked_upload_parts and chunked_upload_bucket_parts; it does not create them unless asked.',
          fix: "Create them with the statements of the README, or sqlChunkStore('main', { shouldCreateTables: true }).",
        });
      }
      throw e;
    }
  }

  async create(record: ChunkedUploadRecord): Promise<void> {
    const { db } = this._connect();
    const values = [
      record.id,
      record.uploader,
      record.route,
      record.owner ?? null,
      record.callerKey,
      record.lengthBytes,
      record.offsetBytes,
      JSON.stringify(record.metadata),
      record.rawMetadata ?? null,
      record.state,
      record.createdAtMs,
      record.expiresAtMs,
      record.claimedUntilMs ?? null,
      record.lastStartBytes ?? null,
      record.lastDigest ?? null,
      record.answer === undefined ? null : JSON.stringify(record.answer),
      record.multipart === undefined ? null : JSON.stringify(record.multipart),
    ];
    const marks = values.map((_, index) => `{${String(index + 1)}}`).join(', ');
    await this._run(
      db,
      `INSERT INTO chunked_uploads (${COLUMNS.join(', ')}) VALUES (${marks})`,
      values,
    );
  }

  async find(id: string): Promise<ChunkedUploadRecord | undefined> {
    const { db } = this._connect();
    const rows = await this._read(
      db,
      `SELECT ${COLUMNS.join(', ')} FROM chunked_uploads WHERE id = {1}`,
      [id],
    );
    const row = rows[0] as Row | undefined;
    return row === undefined ? undefined : this._recordOf(row);
  }

  async countActive(callerKey: string, nowMs: number): Promise<number> {
    const { db } = this._connect();
    const rows = await this._read(
      db,
      "SELECT COUNT(*) AS n FROM chunked_uploads WHERE caller_key = {1} AND state = 'uploading' AND expires_at_ms > {2}",
      [callerKey, nowMs],
    );
    return numberOf((rows[0] as { n?: unknown } | undefined)?.n ?? 0);
  }

  async append(id: string, write: ChunkWrite): Promise<boolean> {
    const { db } = this._connect();
    const end = write.startBytes + write.bytes.length;
    return db.transaction(async (tx) => {
      const moved = await this._run(
        tx,
        'UPDATE chunked_uploads SET offset_bytes = {1}, expires_at_ms = {2}, last_start_bytes = {3}, ' +
          "last_digest = {4} WHERE id = {5} AND offset_bytes = {3} AND state = 'uploading'",
        [end, write.expiresAtMs, write.startBytes, write.digest, id],
      );
      if (moved.affected !== 1) {
        return false;
      }
      // A row left at this start by a write that lost its offset is replaced.
      await this._run(
        tx,
        'DELETE FROM chunked_upload_parts WHERE upload_id = {1} AND start_bytes = {2}',
        [id, write.startBytes],
      );
      await this._run(
        tx,
        'INSERT INTO chunked_upload_parts (upload_id, start_bytes, data) VALUES ({1}, {2}, {3})',
        [id, write.startBytes, write.bytes],
      );
      return true;
    });
  }

  async claim(id: string, nowMs: number, untilMs: number): Promise<boolean> {
    const { db } = this._connect();
    const { affected } = await this._run(
      db,
      "UPDATE chunked_uploads SET state = 'completing', claimed_until_ms = {1} WHERE id = {2} " +
        "AND offset_bytes = length_bytes AND (state = 'uploading' OR " +
        "(state = 'completing' AND (claimed_until_ms IS NULL OR claimed_until_ms <= {3})))",
      [untilMs, id, nowMs],
    );
    return affected === 1;
  }

  async release(id: string): Promise<void> {
    const { db } = this._connect();
    await this._run(
      db,
      "UPDATE chunked_uploads SET state = 'uploading', claimed_until_ms = NULL WHERE id = {1}",
      [id],
    );
  }

  async finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void> {
    const { db } = this._connect();
    await db.transaction(async (tx) => {
      await this._run(
        tx,
        "UPDATE chunked_uploads SET state = 'done', claimed_until_ms = NULL, expires_at_ms = {1}, " +
          'answer = {2} WHERE id = {3}',
        [expiresAtMs, answer === undefined ? null : JSON.stringify(answer), id],
      );
      await this._dropAll(tx, id);
    });
  }

  /**
   * One chunk at a time, by the next start, so a large upload never sits in memory; from
   * `fromBytes` on, the chunk it falls in cut at it.
   * @yields {Uint8Array} A chunk.
   */
  async *chunks(id: string, fromBytes = 0): AsyncIterable<Uint8Array> {
    const { db, d } = this._connect();
    let from = -1;
    let skip = 0;
    if (fromBytes > 0) {
      const first = await this._startAtOrBefore(db, id, fromBytes);
      if (first !== undefined) {
        from = first - 1;
        skip = fromBytes - first;
      }
    }
    for (;;) {
      const rows = await this._read(
        db,
        'SELECT start_bytes, data FROM chunked_upload_parts WHERE upload_id = {1} AND start_bytes > {2} ' +
          `ORDER BY start_bytes ${d.limit(1)}`,
        [id, from],
      );
      const row = rows[0] as { start_bytes: unknown; data: unknown } | undefined;
      if (row === undefined) {
        return;
      }
      from = numberOf(row.start_bytes);
      const bytes = d.bytesOf(row.data);
      if (skip >= bytes.length) {
        skip = 0;
        continue;
      }
      yield skip > 0 ? bytes.subarray(skip) : bytes;
      skip = 0;
    }
  }

  async keepPart(id: string, part: ChunkPart): Promise<void> {
    const { db } = this._connect();
    await db.transaction(async (tx) => {
      await this._run(
        tx,
        'DELETE FROM chunked_upload_bucket_parts WHERE upload_id = {1} AND part_number = {2}',
        [id, part.partNumber],
      );
      await this._run(
        tx,
        'INSERT INTO chunked_upload_bucket_parts (upload_id, part_number, etag, size_bytes, end_bytes) ' +
          'VALUES ({1}, {2}, {3}, {4}, {5})',
        [id, part.partNumber, part.etag, part.sizeBytes, part.endBytes],
      );
      // A chunk ends where the next starts: the chunks before the one the part ends in go.
      const last = await this._startAtOrBefore(tx, id, part.endBytes);
      if (last !== undefined) {
        await this._run(
          tx,
          'DELETE FROM chunked_upload_parts WHERE upload_id = {1} AND start_bytes < {2}',
          [id, last],
        );
      }
    });
  }

  async parts(id: string): Promise<readonly ChunkPart[]> {
    const { db } = this._connect();
    const rows = await this._read(
      db,
      'SELECT part_number, etag, size_bytes, end_bytes FROM chunked_upload_bucket_parts ' +
        'WHERE upload_id = {1} ORDER BY part_number',
      [id],
    );
    return rows.map((r) => ({
      partNumber: numberOf(r['part_number']),
      etag: String(r['etag']),
      sizeBytes: numberOf(r['size_bytes']),
      endBytes: numberOf(r['end_bytes']),
    }));
  }

  async markAssembled(id: string): Promise<void> {
    const record = await this.find(id);
    if (record?.multipart === undefined) {
      return;
    }
    const { db } = this._connect();
    await this._run(db, 'UPDATE chunked_uploads SET multipart = {1} WHERE id = {2}', [
      JSON.stringify({ ...record.multipart, isAssembled: true }),
      id,
    ]);
  }

  async remove(id: string): Promise<void> {
    const { db } = this._connect();
    await db.transaction(async (tx) => {
      await this._dropAll(tx, id);
      await this._run(tx, 'DELETE FROM chunked_uploads WHERE id = {1}', [id]);
    });
  }

  /** Deletes the chunks and the kept parts of an upload. */
  private async _dropAll(executor: SqlExecutor, id: string): Promise<void> {
    await this._run(executor, 'DELETE FROM chunked_upload_parts WHERE upload_id = {1}', [id]);
    await this._run(executor, 'DELETE FROM chunked_upload_bucket_parts WHERE upload_id = {1}', [
      id,
    ]);
  }

  /** The start of the chunk a byte falls in: the last start at or before it. */
  private async _startAtOrBefore(
    executor: SqlExecutor,
    id: string,
    bytes: number,
  ): Promise<number | undefined> {
    const { rows } = await this._run(
      executor,
      'SELECT MAX(start_bytes) AS s FROM chunked_upload_parts WHERE upload_id = {1} AND start_bytes <= {2}',
      [id, bytes],
    );
    const row = (rows as Rows)[0];
    const value = row === undefined ? undefined : (row['s'] ?? row['S']);
    return optionalNumber(value);
  }

  async expired(nowMs: number, limit: number): Promise<readonly string[]> {
    const { db, d } = this._connect();
    const rows = await this._read(
      db,
      `SELECT id FROM chunked_uploads WHERE expires_at_ms <= {1} ORDER BY expires_at_ms ${d.limit(limit)}`,
      [nowMs],
    );
    return rows.map((r) => String((r as { id: unknown }).id));
  }

  /** A record of a row. */
  private _recordOf(row: Row): ChunkedUploadRecord {
    const metadata: Record<string, string> = {};
    const parsed = JSON.parse(String(row.metadata)) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        Object.defineProperty(metadata, key, { value, enumerable: true });
      }
    }
    return {
      id: String(row.id),
      uploader: String(row.uploader),
      route: String(row.route),
      owner: optionalText(row.owner),
      callerKey: String(row.caller_key),
      lengthBytes: numberOf(row.length_bytes),
      offsetBytes: numberOf(row.offset_bytes),
      metadata,
      rawMetadata: optionalText(row.raw_metadata),
      state: String(row.state) as ChunkedUploadState,
      createdAtMs: numberOf(row.created_at_ms),
      expiresAtMs: numberOf(row.expires_at_ms),
      claimedUntilMs: optionalNumber(row.claimed_until_ms),
      lastStartBytes: optionalNumber(row.last_start_bytes),
      lastDigest: optionalText(row.last_digest),
      answer: this._answerOf(row.answer),
      multipart: this._multipartOf(row.multipart),
    };
  }

  /** The multipart upload of a column, or `undefined` when there is none or it is not one. */
  private _multipartOf(value: unknown): ChunkedUploadMultipart | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const parsed = JSON.parse(value) as Partial<Record<keyof ChunkedUploadMultipart, unknown>>;
    if (
      typeof parsed.key !== 'string' ||
      typeof parsed.uploadId !== 'string' ||
      typeof parsed.partBytes !== 'number'
    ) {
      return undefined;
    }
    return {
      key: parsed.key,
      uploadId: parsed.uploadId,
      partBytes: parsed.partBytes,
      ...(parsed.isAssembled === true ? { isAssembled: true } : {}),
    };
  }

  /** The kept answer of a column, or `undefined` when there is none or it is not one. */
  private _answerOf(value: unknown): ChunkedUploadAnswer | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const parsed = JSON.parse(value) as Partial<Record<keyof ChunkedUploadAnswer, unknown>>;
    if (typeof parsed.status !== 'number') {
      return undefined;
    }
    const headers: Record<string, string> = {};
    if (typeof parsed.headers === 'object' && parsed.headers !== null) {
      for (const [name, text] of Object.entries(parsed.headers)) {
        if (typeof text === 'string') {
          Object.defineProperty(headers, name, { value: text, enumerable: true });
        }
      }
    }
    return {
      status: parsed.status,
      headers,
      ...(typeof parsed.body === 'string' ? { body: parsed.body } : {}),
    };
  }

  /**
   * Adds a column to a table made before it, when it lacks it. Pods that start together race for
   * it: a failed statement whose column is there now counts as done; any other failure stays.
   */
  private async _addColumn(db: SqlBase, d: Dialect, { table, column }: AddedColumn): Promise<void> {
    if (await this._hasColumn(db, table, column)) {
      return;
    }
    try {
      await db.execute(d.addColumn(table, column));
    } catch (e) {
      if (
        !(e instanceof SqlQueryError || e instanceof SqlDuplicateError) ||
        !(await this._hasColumn(db, table, column))
      ) {
        throw e;
      }
    }
  }

  /** Whether a table has a column: a query of a missing one fails. */
  private async _hasColumn(db: SqlBase, table: string, column: string): Promise<boolean> {
    try {
      await db.execute(`SELECT ${column} FROM ${table} WHERE 1 = 0`);
      return true;
    } catch (e) {
      if (e instanceof SqlQueryError) {
        return false;
      }
      throw e;
    }
  }

  /**
   * The rows of a statement written with `{n}` markers. On a database with LOBs (`hasLobs`) the
   * statement runs in a transaction, so its LOBs are read on their connection before it ends, and
   * the column names are given in lower case.
   */
  private async _read(db: SqlBase, sql: string, values: readonly unknown[]): Promise<Rows> {
    if (!this._connect().d.hasLobs) {
      return (await this._run(db, sql, values)).rows as Rows;
    }
    return db.transaction(async (tx) => {
      const { rows } = await this._run(tx, sql, values);
      const read: Record<string, unknown>[] = [];
      for (const row of rows as Rows) {
        const entries: [string, unknown][] = [];
        for (const [key, value] of Object.entries(row)) {
          entries.push([key.toLowerCase(), isLargeObject(value) ? await value.getData() : value]);
        }
        read.push(Object.fromEntries(entries));
      }
      return read;
    });
  }

  /** Runs a statement written with `{n}` markers. */
  private _run(
    executor: SqlExecutor,
    sql: string,
    values: readonly unknown[],
  ): ReturnType<SqlExecutor['execute']> {
    const rendered = this._connect().d.render(sql, values);
    return executor.execute(rendered.sql, rendered.params);
  }

  /**
   * The connection of the reference and the dialect of its database, resolved once.
   * @throws {DeveloperError} `leyyo.file.chunked.sql.unsupported-database` and those of `_resolve`.
   */
  private _connect(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db !== undefined && this._dialect !== undefined) {
      return { db: this._db, d: this._dialect };
    }
    const db = this._resolve();
    const dialect = DIALECTS[db.tech];
    if (dialect === undefined) {
      const supported = Object.keys(DIALECTS).join(', ');
      throw new DeveloperError(
        'leyyo.file.chunked.sql.unsupported-database',
        `The SQL store of chunked uploads supports ${supported}, not ${db.tech}`,
        {
          database: db.name,
          tech: db.tech,
          hint: `The store writes SQL of its own per database; it has it for ${supported} only.`,
          fix: 'Give a connection of a supported database.',
        },
      );
    }
    this._db = db;
    this._dialect = dialect;
    return { db, d: dialect };
  }

  /** The connection of the reference (`prv.6.3`). */
  private _resolve(): SqlBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = sqls.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.file.chunked.sql.not-found',
          `No SQL connection is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of SQL connections (sqls) when the store opens.',
            fix: `Create the connection with the name "${ref}" (e.g. SqlPostgres.named('${ref}').configure(...)), or pass the connection itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isSql(value)) {
      throw new DeveloperError(
        'leyyo.file.chunked.sql.wrong-kind',
        'The store of chunked uploads takes a SQL connection',
        {
          given: typeof value,
          hint: 'sqlChunkStore takes a connection of @leyyo/sql: its name in sqls, its token or the object.',
          fix: "sqlChunkStore('main'), or the connection .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The store of chunked uploads on a SQL connection, given by name, token or object (`prv.6.3`):
 * `ChunkedUploader.create().store(sqlChunkStore('main', { shouldCreateTables: true })).attach()`.
 */
export function sqlChunkStore(ref: SqlRef, options: SqlChunkStoreOptions = {}): ChunkStore {
  return new SqlChunkStore(ref, options);
}
