/** The namespace of the collections: the tables are `{prefix}file_uploads`, `_upload_chunks`, `_upload_parts`. */
export const FILE_RECORDS_NAMESPACE = 'file';

/** The largest record of a record store's database, by its `tech`, in bytes. */
export const RECORD_LIMITS: Readonly<Record<string, number>> = {
  postgres: 67_108_864,
  mysql: 16_777_216,
  mssql: 67_108_864,
  oracle: 67_108_864,
  couchbase: 20_000_000,
  mongodb: 16_777_216,
  cosmos: 2_097_152,
  firestore: 1_048_576,
  dynamodb: 409_600,
  memory: 16_777_216,
};

/** The largest record of a database the table does not know. */
export const DEFAULT_RECORD_BYTES = 409_600;

/** What a chunk record holds besides its bytes, at most. */
export const CHUNK_OVERHEAD_BYTES = 4096;

/** The TTL field of an upload: set when it is `done`, so the record goes after its keep time. */
export const KEPT_PATH = 'keptUntilMs';

/**
 * The indexes of the uploads: the active uploads of a caller, the expired ones. The record layer
 * ends the order of a page with the record key (the upload id), so `expiry` needs no field for it.
 */
export const UPLOAD_INDEXES = [
  { name: 'caller', fields: ['callerKey', 'state', 'expiresAtMs'] },
  { name: 'expiry', fields: ['state', 'expiresAtMs'] },
] as const;

/** The index of the chunks: by their upload, in order. */
export const CHUNK_INDEXES = [{ name: 'upload', fields: ['uploadId', 'startBytes'] }] as const;

/** The index of the kept parts: by their upload, in order. */
export const PART_INDEXES = [{ name: 'upload', fields: ['uploadId', 'partNumber'] }] as const;
