import type { ChunkStore } from '@leyyo/file-chunked';

/** The settings of a chunk store on the file system. */
export interface FilesChunkStoreOptions {
  /**
   * The folder of the uploads, made when missing. Without it the store keeps them in
   * `<FILE_CHUNKED_FILES_FOLDER>/<name>`. Pods share it only on a shared volume.
   */
  readonly folder?: string;
}

/** A chunk whose bytes are written as they arrive (`FilesChunkStore.appendStream`). */
export interface ChunkStreamWrite {
  /** Where the chunk starts: the offset of the upload. */
  readonly startBytes: number;
  /** The bytes as they arrive: the body of the `PATCH` read as a stream. */
  readonly bytes: AsyncIterable<Uint8Array>;
  /** The new expiry of the upload, epoch milliseconds; written before the first byte. */
  readonly expiresAtMs: number;
}

/** What `appendStream` kept of a chunk. */
export interface ChunkStreamWritten {
  /** How many bytes were kept; the offset of the upload moved by them. */
  readonly sizeBytes: number;
  /** The SHA-256 of the kept bytes (hex). */
  readonly digest: string;
  /** Bytes came past the declared length of the upload; they were not written. */
  readonly isPastLength: boolean;
  /**
   * Why the bytes stopped before their end (the client went, the server cut the request); the
   * bytes before it are kept, as after any cut.
   */
  readonly failure?: unknown;
}

/**
 * A chunk store whose uploads live in a folder (`ChunkedFiles`): a folder per upload with its
 * record (`upload.json`) and the chunks that wait for a part or the completion.
 */
export interface FilesChunkStore extends ChunkStore {
  /** The folder of the uploads; known once the store is open. */
  readonly folder: string | undefined;
  /**
   * Appends a chunk as its bytes arrive, into `<start>.open` of the folder of its upload: after a
   * kill the next start of the store keeps the bytes written so far, so `HEAD` answers the byte
   * the client stood at (file-234). The same checks as `append`: `undefined`, with nothing
   * written, when the upload is not `uploading` or its offset is not `write.startBytes`. The bytes
   * past the declared length are not written; a source that fails keeps the bytes before it.
   * The uploader calls `append` with whole chunks until the server hands a chunk to its route as
   * a stream.
   */
  appendStream(id: string, write: ChunkStreamWrite): Promise<ChunkStreamWritten | undefined>;
}
