import type { ChunkedUploadState } from './chunked-upload-state.ts';

/** A chunked upload as its store keeps it: what was declared, how far it is, who owns it. */
export interface ChunkedUploadRecord {
  /** The random id of the upload, the last segment of its address (192 bits, base64url). */
  readonly id: string;
  /** The name of the uploader the upload belongs to (`ChunkedUploader.create(name)`). */
  readonly uploader: string;
  /** The route that created it, `Class.member`, so a chunk of another route is refused. */
  readonly route: string;
  /**
   * Who started it (`owner` of the route, the `sub` claim by default); only that caller may go on
   * or delete it. `undefined` when the call had no caller: the address alone is the capability.
   */
  readonly owner?: string | undefined;
  /**
   * The key the concurrency limit counts by: the owner, else the address the call came from
   * (`peer` of the core's `CallRequest`, never a forwarded header).
   */
  readonly callerKey: string;
  /** The declared size (`Upload-Length`). */
  readonly lengthBytes: number;
  /** How many bytes arrived, in order (`Upload-Offset`). */
  readonly offsetBytes: number;
  /** The decoded `Upload-Metadata` (`filename`, `filetype`, ...). */
  readonly metadata: Readonly<Record<string, string>>;
  /** The `Upload-Metadata` header as the client sent it, given back by `HEAD`. */
  readonly rawMetadata?: string | undefined;
  readonly state: ChunkedUploadState;
  /** Epoch milliseconds. */
  readonly createdAtMs: number;
  /** When it and its chunks are removed, epoch milliseconds; moved on by every chunk. */
  readonly expiresAtMs: number;
  /** Until when the call completing it holds it, epoch milliseconds; another may take it after. */
  readonly claimedUntilMs?: number | undefined;
  /** Where the last chunk started, to answer a repeat of it (a lost answer). */
  readonly lastStartBytes?: number | undefined;
  /** The SHA-256 of the last chunk (hex), to answer a repeat of it. */
  readonly lastDigest?: string | undefined;
  /**
   * The answer of the completion, kept with a `done` upload so a repeat of its last chunk (the
   * client lost the answer) gets it again; absent when it was not kept (`CHUNKED_ANSWER_MAX_BYTES`,
   * `shouldKeepAnswer`).
   */
  readonly answer?: ChunkedUploadAnswer | undefined;
}

/** The answer of a completed upload as its store keeps it. */
export interface ChunkedUploadAnswer {
  /** The status of the answer: 200 with a body, 204 without. */
  readonly status: number;
  /**
   * The headers of the upload flow a client reads (`Upload-Offset`); never the headers the
   * handler set itself (a cookie is a secret, and the answer control cannot read them back).
   */
  readonly headers: Readonly<Record<string, string>>;
  /** The handler's result as JSON text (at most `CHUNKED_ANSWER_MAX_BYTES`); absent for 204. */
  readonly body?: string | undefined;
}

/** A chunk to append: where it starts, its bytes and their SHA-256 (hex). */
export interface ChunkWrite {
  readonly startBytes: number;
  readonly bytes: Uint8Array;
  readonly digest: string;
  /** The new expiry of the upload, epoch milliseconds. */
  readonly expiresAtMs: number;
}

/**
 * Where the sessions and the chunks of chunked uploads live, shared by every pod: the next chunk
 * of an upload may reach any of them. A database of `@leyyo/sql` (`@leyyo/file-chunked-sql`) or a
 * memory store for tests (`@leyyo/file-chunked/testing`). Every change is atomic, so two calls at
 * once never both win.
 */
export interface ChunkStore {
  /** A name for logs and errors (`sql:main`). */
  readonly name: string;
  /**
   * The largest chunk the store keeps in one row or document; a route with a larger
   * `chunkSizeBytes` stops the start.
   */
  readonly maxChunkBytes: number;
  /** Opens the store: resolves its connection, makes or checks its tables. */
  open(): Promise<void>;
  /** Writes a new upload. */
  create(record: ChunkedUploadRecord): Promise<void>;
  /** The upload, or `undefined`. */
  find(id: string): Promise<ChunkedUploadRecord | undefined>;
  /** How many uploads of a caller are `uploading` and not expired at `nowMs`. */
  countActive(callerKey: string, nowMs: number): Promise<number>;
  /**
   * Appends a chunk when the upload is `uploading` and its offset is `write.startBytes`: the chunk
   * is kept, the offset moves to its end and the last chunk is remembered, all at once. `false`
   * when the offset moved or the state changed (another call won); nothing is written then.
   */
  append(id: string, write: ChunkWrite): Promise<boolean>;
  /**
   * Takes the completion of an upload whose every byte arrived: `uploading`, or `completing` with
   * a claim that ended before `nowMs`, becomes `completing` until `untilMs`. `false` when another
   * call holds it or it is not complete.
   */
  claim(id: string, nowMs: number, untilMs: number): Promise<boolean>;
  /**
   * Gives a claimed upload back (`uploading`), after its completion failed in a way a retry may
   * fix (the handler failed); its chunks stay.
   */
  release(id: string): Promise<void>;
  /**
   * Marks a claimed upload `done` until `expiresAtMs` and drops its chunks; only its record stays,
   * with the answer of its completion when given, to answer a repeat of its last chunk.
   */
  finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void>;
  /** The chunks of an upload in order, one at a time, never all in memory. */
  chunks(id: string): AsyncIterable<Uint8Array>;
  /** Removes an upload and its chunks; nothing when it is gone. */
  remove(id: string): Promise<void>;
  /** The ids of at most `limit` uploads that expired before `nowMs`. */
  expired(nowMs: number, limit: number): Promise<readonly string[]>;
}
