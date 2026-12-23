import { afterAll, beforeAll, describe } from 'vitest';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketMemory } from '@leyyo/bucket/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { recordStores, type RecordStore } from '@leyyo/record';
import { CouchbaseRecordStore } from '@leyyo/record-couchbase';
import { MongoRecordStore } from '@leyyo/record-mongodb';
import { MssqlRecordStore } from '@leyyo/record-mssql';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { OracleRecordStore } from '@leyyo/record-oracle';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import { ChunkedUploader, type ChunkedUploaderOptions } from '@leyyo/file-chunked';
import { ChunkedRecords, type RecordsChunkStore } from '@leyyo/file-chunked-records';
import { recordsChunkStore } from '../src/records-chunk-store.ts';
import { chunkStoreSuite, chunkedUploadSuite } from '@leyyo/file-testing';
import type { SqlServerOptions } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { NodeHttpProvider } from '@leyyo/server-node';
import { schemaRaceTest, sharedStoreScenarios } from './scenarios.ts';
import { vitestKit } from '@leyyo/test/vitest';

// The records store on real servers, each when its keys are set (the keys of the drivers'
// configs; the ly-* containers of leyyo/docker-compose); skipped otherwise. Each run makes a place
// of its own (a schema, a database, a scope) and removes it at the end.
const SERVER_MS = 240_000;

/** The record store of a run and how to remove its place. */
interface ServerTarget {
  readonly store: RecordStore;
  readonly dispose: () => Promise<void>;
}

const sql = (prefix: string): SqlServerOptions => {
  const env = testTool.envOf(prefix);
  return {
    host: env['host'] ?? '',
    port: env['port'] === undefined ? undefined : Number(env['port']),
    database: env['database'] ?? '',
    user: env['user'] ?? '',
    password: env['password'],
  };
};

const server = () => NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();

/** The shared suites on the record store `create` makes, under `name`. */
function serverSuite(name: string, create: (place: string) => Promise<ServerTarget>): void {
  let target: ServerTarget | undefined;
  let schemaRace: PromiseSettledResult<void>[] = [];
  let buckets = 0;
  const entityName = (): string => target?.store.name ?? '';

  beforeAll(async () => {
    if (!config.isLoaded) {
      config.load({ sources: [testTool.source({})] });
    }
    target = await create(`chunked_${String(process.pid)}_${String(Date.now() % 1_000_000)}`);
    // Two pods that open at once on a new place, both creating the collections and indexes.
    schemaRace = await Promise.allSettled(
      [1, 2].map((): Promise<void> =>
        recordsChunkStore({ store: entityName(), shouldCreateCollections: true }).open(),
      ),
    );
  }, SERVER_MS);

  afterAll(async () => {
    try {
      await target?.dispose();
    } finally {
      await target?.store.close();
      recordStores.$testReset();
    }
  }, SERVER_MS);

  const opened = async (): Promise<RecordsChunkStore> => {
    const store = recordsChunkStore({ store: entityName() });
    await store.open();
    return store;
  };
  schemaRaceTest(name, () => Promise.resolve(schemaRace));

  describe(`records on ${name}`, () => {
    chunkStoreSuite(`records store on ${name}`, {
      store: () => Promise.resolve(recordsChunkStore({ store: entityName() })),
    });
    sharedStoreScenarios(name, async () => [await opened(), await opened()]);
    // Last: the suite resets the config when it ends.
    chunkedUploadSuite(`records store on ${name}, memory bucket`, {
      server,
      uploader: async (uploader: string, options: ChunkedUploaderOptions) => {
        ChunkedRecords.create(uploader).configure({ store: entityName() }).attach();
        const setup = ChunkedUploader.create(uploader).store(uploader).options(options);
        if (uploader === 'main') {
          buckets++;
          const bucket = BucketMemory.create(`chunked-${name}-${String(buckets)}`)
            .configure({})
            .attach();
          await bucket.connect();
          setup.target(bucket);
        }
        return setup.attach();
      },
    });
  });
}

describe.skipIf(testTool.envOf('SQL_POSTGRES')['host'] === undefined)(
  'postgres',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    serverSuite('postgres', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlPostgres.create(`${prefix}-db`).configure(sql('SQL_POSTGRES')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = PostgresRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP SCHEMA IF EXISTS ${place} CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MYSQL')['host'] === undefined)(
  'mysql',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'MySQL 8.4 (mysql:8.4)',
      kind: 'container',
    });
    serverSuite('mysql', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlMysql.create(`${prefix}-db`).configure(sql('SQL_MYSQL')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = MysqlRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP DATABASE IF EXISTS ${place}`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MSSQL')['host'] === undefined)(
  'mssql',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
      kind: 'container',
    });
    serverSuite('mssql', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlMssql.create(`${prefix}-db`)
        .configure(sql('SQL_MSSQL'))
        .native({ options: { trustServerCertificate: true } })
        .attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${place}`);
      const store = MssqlRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          const { rows } = await database.execute<{ name: string }>(
            `SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID('${place}')`,
          );
          for (const row of rows) {
            await database.execute(`DROP TABLE [${place}].[${row.name}]`);
          }
          await database.execute(`DROP SCHEMA [${place}]`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

// SQL_ORACLE_USER may create and drop users (system): each run is a user of its own.
describe.skipIf(testTool.envOf('SQL_ORACLE')['host'] === undefined)(
  'oracle',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
      kind: 'container',
    });
    serverSuite('oracle', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const database = SqlOracle.create(`${prefix}-db`).configure(sql('SQL_ORACLE')).attach();
      await database.connect();
      await database.execute(`CREATE USER "${place}" NO AUTHENTICATION`);
      await database.execute(`ALTER USER "${place}" QUOTA UNLIMITED ON USERS`);
      const store = OracleRecordStore.create(prefix).database(database).schema(place).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP USER "${place}" CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

const mongo = testTool.envOf('DOCUMENT_MONGODB');
describe.skipIf(mongo['url'] === undefined)(
  'mongodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'MongoDB 8 (mongo:8)',
      kind: 'container',
    });
    serverSuite('mongodb', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const document = DocumentMongodb.create(`${prefix}-doc`)
        .configure({
          url: mongo['url'] ?? '',
          database: `${mongo['database'] ?? 'leyyo_test'}_${place}`,
        })
        .attach();
      await document.connect();
      const store = MongoRecordStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await document.connected.db.dropDatabase();
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);

const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
describe.skipIf(couchbase['url'] === undefined)(
  'couchbase',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/file-chunked-records',
      target: 'Couchbase Server 8.0.3 (couchbase/server:8.0.3)',
      kind: 'container',
    });
    serverSuite('couchbase', async (place) => {
      const prefix = place.replaceAll('_', '-');
      const document = DocumentCouchbase.create(`${prefix}-doc`)
        .configure({
          url: couchbase['url'] ?? '',
          username: couchbase['username'] ?? '',
          password: couchbase['password'] ?? '',
          bucket: couchbase['bucket'] ?? 'leyyo_test',
          scope: place,
        })
        .attach();
      await document.connect();
      const manager = document.connected.bucket.collections();
      await manager.createScope(place);
      const store = CouchbaseRecordStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await manager.dropScope(place);
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);
