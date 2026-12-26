import type { ChunkDigest } from './chunk-digest.ts';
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
  readonly completionClaim?: string | undefined;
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
  /**
   * The multipart upload of the target bucket the chunks go to as parts (native parts), begun by
   * the creation; absent when the upload is put together from its chunks at the end.
   */
  readonly multipart?: ChunkedUploadMultipart | undefined;
}

/** The multipart upload of a chunked upload whose chunks go to the target bucket as parts. */
export interface ChunkedUploadMultipart {
  /** The key of the object, without the prefix of the bucket connection. */
  readonly key: string;
  /** The id the storage gave the multipart upload. */
  readonly uploadId: string;
  /** The size of every part but the last, fixed by the creation. */
  readonly partBytes: number;
  /**
   * Set before the completion puts the parts together: the object may exist from then on, so a
   * repeat of the completion takes it as it is and a removal deletes it.
   */
  readonly isAssembled?: boolean | undefined;
}

/** A part of a multipart upload the store keeps: what `completeMultipart` needs and its end. */
export interface ChunkPart {
  /** The number of the part, from 1. */
  readonly partNumber: number;
  /** The entity tag the storage gave the part. */
  readonly etag: string;
  readonly sizeBytes: number;
  /** Where the part ends in the file: the chunks before it are no longer needed. */
  readonly endBytes: number;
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
  /**
   * Where the chunk of the client starts when parts of it went to the bucket before these bytes
   * (`appendPart`); `digest` counts them too. The store keeps it as `lastStartBytes`, so a repeat
   * of the chunk is known; `startBytes` by default.
   */
  readonly chunkStartBytes?: number | undefined;
}

/** A part of a chunk that went to the target bucket without the store (`ChunkStore.appendPart`). */
export interface ChunkPartWrite {
  /** The offset of the upload; the part may start before it, with bytes the store holds. */
  readonly startBytes: number;
  /** The part as the bucket took it; its end is the new offset. */
  readonly part: ChunkPart;
  /** Where the chunk of the client starts. */
  readonly chunkStartBytes: number;
  /** The SHA-256 (hex) of the bytes of the chunk up to the end of the part. */
  readonly digest: string;
  /** The new expiry of the upload, epoch milliseconds. */
  readonly expiresAtMs: number;
}

/** A chunk whose bytes are written as they arrive (`ChunkStore.appendStream`). */
export interface ChunkStreamWrite {
  /** Where the chunk starts: the offset of the upload. */
  readonly startBytes: number;
  /** The bytes as they arrive: the body of the `PATCH` read as a stream. */
  readonly bytes: AsyncIterable<Uint8Array>;
  /** The new expiry of the upload, epoch milliseconds; written before the first byte. */
  readonly expiresAtMs: number;
  /**
   * The chunk of the client when parts of it went to the bucket before these bytes (`appendPart`):
   * where it starts, kept as `lastStartBytes`, and the SHA-256 of those parts, which the store
   * goes on with, so the digest is that of the whole chunk.
   */
  readonly chunk?: { readonly startBytes: number; readonly hash: ChunkDigest } | undefined;
}

/** What `appendStream` kept of a chunk. */
export interface ChunkStreamWritten {
  /** How many bytes were kept; the offset of the upload moved by them. */
  readonly sizeBytes: number;
  /** The SHA-256 of the kept bytes (hex), with the bytes of `chunk` before them. */
  readonly digest: string;
  /** Bytes came past the declared length of the upload; they were not written. */
  readonly isPastLength: boolean;
  /**
   * Why the bytes stopped before their end (the client went, the server cut the request, the
   * chunk was too large); the bytes before it are kept, as after any cut.
   */
  readonly failure?: unknown;
}

/** The terminal action of the holder of a completion claim. */
export type ChunkCompletion =
  | { readonly kind: 'release' }
  | { readonly kind: 'discard' }
  | {
      readonly kind: 'finish';
      readonly expiresAtMs: number;
      readonly answer?: ChunkedUploadAnswer | undefined;
    };

/** Whether the upload can be removed without cancelling an active completion. */
export function canRemoveUpload(
  record: ChunkedUploadRecord,
  nowMs: number,
  expiredOnly: boolean,
): boolean {
  return (
    (!expiredOnly || record.expiresAtMs <= nowMs) &&
    (record.state !== 'completing' || (record.claimedUntilMs ?? 0) <= nowMs)
  );
}

/**
 * Where the sessions and the chunks of chunked uploads live, shared by every pod: the next chunk
 * of an upload may reach any of them. The system records of any record store
 * (`@leyyo/file-chunked-records`) or a memory store for tests (`@leyyo/file-chunked/testing`).
 * Every change is atomic, so two calls at once never both win.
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
   * Optional: appends a chunk as its bytes arrive, so a store that keeps them as they come (a
   * folder, `@leyyo/file-chunked-files`) keeps the bytes of a chunk cut by a kill or a client that
   * went, and the client resumes after them (file-234). The same checks as `append`: `undefined`,
   * with nothing read or written, when the upload is not `uploading` or its offset is not
   * `write.startBytes`. The bytes past the declared length are not written; a source that fails
   * keeps the bytes before it. The flow calls it when the server hands the body as a stream
   * (`@StreamBody` of `@leyyo/server`), else `append` with the whole chunk.
   */
  appendStream?(id: string, write: ChunkStreamWrite): Promise<ChunkStreamWritten | undefined>;
  /**
   * Takes the completion of an upload whose every byte arrived: `uploading`, or `completing` with
   * a claim that ended before `nowMs`, becomes `completing` until `untilMs`. `false` when another
   * call holds it or it is not complete.
   */
  claim(id: string, nowMs: number, untilMs: number, claim?: string): Promise<boolean>;
  /**
   * Extends a completion claim to `untilMs` while the upload is `completing` with the same
   * `claim`, atomically: the completion renews it as it makes progress, so a long assembly keeps
   * its upload and no retry, `HEAD` or termination takes it over. `false` when the claim is lost
   * (another call took it, the upload settled or is gone); never `undefined`: the uploader stops
   * the completion with `leyyo.file.chunked.store-answer-not-boolean` then.
   */
  renewClaim(id: string, claim: string, untilMs: number): Promise<boolean>;
  /** Atomically applies the outcome only while the same completion claim is recorded. */
  settleCompletion(id: string, claim: string, outcome: ChunkCompletion): Promise<boolean>;
  /**
   * Gives a claimed upload back (`uploading`), after its completion failed in a way a retry may
   * fix (the handler failed); its chunks stay.
   */
  release(id: string): Promise<void>;
  /**
   * Marks a claimed upload `done` until `expiresAtMs` and drops its chunks and parts; only its
   * record stays, with the answer of its completion when given, to answer a repeat of its last
   * chunk.
   */
  finish(id: string, expiresAtMs: number, answer?: ChunkedUploadAnswer): Promise<void>;
  /**
   * The chunks of an upload in order, one at a time, never all in memory; from `fromBytes` on
   * (0 by default), the first one cut at it.
   */
  chunks(id: string, fromBytes?: number): AsyncIterable<Uint8Array>;
  /**
   * Optional: fills `into` with the bytes of an upload from `fromBytes` on and gives how many it
   * wrote; fewer than `into.length` only when the chunks end or are gone before it is full. A
   * store that reads a range straight into the caller's memory (a folder,
   * `@leyyo/file-chunked-files`) has it, so a native part is read into the one buffer that goes to
   * the bucket, without a buffer per piece and a copy of each (file-236). Without it the uploader
   * reads `chunks`.
   */
  read?(id: string, fromBytes: number, into: Uint8Array): Promise<number>;
  /**
   * Keeps a part written to the target bucket and drops the chunks that end at or before its end,
   * the part first; a part of the same number is replaced. Nothing when the upload is gone.
   */
  keepPart(id: string, part: ChunkPart): Promise<void>;
  /**
   * Appends a part of a chunk whose bytes went to the target bucket without the store (file-236),
   * when the upload is `uploading` and its offset is `write.startBytes`: the part is kept, the
   * offset moves to its end and the last chunk is remembered, all at once, so the offset never
   * counts a part that is not kept, nor `parts` one the offset does not count. Then the chunks the
   * part covers are dropped. `false`, with nothing kept, when another call won.
   */
  appendPart(id: string, write: ChunkPartWrite): Promise<boolean>;
  /** The kept parts of an upload, by their numbers. */
  parts(id: string): Promise<readonly ChunkPart[]>;
  /**
   * Marks the multipart upload of an upload assembled (`isAssembled`), before the completion puts
   * its parts together. Returns false if the upload is missing, has no parts or lost the given claim.
   * Check claim ownership atomically with the update. Always a boolean: a store that answers
   * nothing (`undefined`) stops every native completion with
   * `leyyo.file.chunked.store-answer-not-boolean`.
   */
  markAssembled(id: string, claim?: string): Promise<boolean>;
  /** Removes an upload, its chunks and its parts; nothing when it is gone. */
  remove(id: string): Promise<void>;
  /** Removes an eligible upload atomically and returns the removed record for native cleanup. */
  removeInactive(
    id: string,
    nowMs: number,
    expiredOnly?: boolean,
  ): Promise<ChunkedUploadRecord | undefined>;
  /**
   * The ids of at most `limit` uploads that expired before `nowMs` and that `removeInactive` may
   * remove (`canRemoveUpload`): a `completing` one only once its claim ran out, so claimed uploads
   * never fill a batch of the sweep.
   */
  expired(nowMs: number, limit: number): Promise<readonly string[]>;
  /**
   * The store's clock in milliseconds since the epoch, so every pod judges expiry and claims by
   * one clock; without it the uploader takes the process clock.
   */
  now?(): Promise<number>;
  /**
   * Removes what expired and needs nothing of the uploader (no multipart upload to give up, no
   * event): the `done` uploads kept to answer a repeat, by the store's own expiry. The sweep calls
   * it after the expired uploads; how many went (`-1` when the store does not say).
   */
  purge?(): Promise<number>;
}
