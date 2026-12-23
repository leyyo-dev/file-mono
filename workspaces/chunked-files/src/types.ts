import type { ChunkStore, ChunkStreamWrite, ChunkStreamWritten } from '@leyyo/file-chunked';

export type { ChunkStreamWrite, ChunkStreamWritten };

/** The settings of a chunk store on the file system. */
export interface FilesChunkStoreOptions {
  /**
   * The folder of the uploads, made when missing. Without it the store keeps them in
   * `<FILE_CHUNKED_FILES_FOLDER>/<name>`. Pods share it only on a shared volume.
   */
  readonly folder?: string;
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
   * The uploader calls it when the server hands the chunk to its route as a stream (`@StreamBody`
   * of `@leyyo/server`), else `append` with the whole chunk.
   */
  appendStream(id: string, write: ChunkStreamWrite): Promise<ChunkStreamWritten | undefined>;
  /**
   * Fills `into` with the bytes of an upload from `fromBytes` on, read from the chunk files
   * straight into it, and gives how many it wrote: fewer than `into.length` when the chunks end
   * before it is full, and none of a later chunk when the bytes at `fromBytes` are gone (a kept
   * part dropped them). The uploader reads a native part with it, into the one buffer that goes to
   * the bucket (file-236).
   */
  read(id: string, fromBytes: number, into: Uint8Array): Promise<number>;
}
