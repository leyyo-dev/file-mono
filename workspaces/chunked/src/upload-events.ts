import { BaseError, logger } from '@leyyo/core';
import type { FileLookup } from '@leyyo/file';
import type { ChunkedFile } from './chunked-file.ts';
import type { ChunkedFileForm } from './chunked-file-form.ts';
import type { ChunkedUploader } from './chunked-uploader.ts';
import { chunkedMetrics } from './metrics.ts';
import type { ChunkedUploadRecord } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('UploadEvents'));

/** An upload session that opened: its creation (`POST`) was stored. */
export interface ChunkedUploadCreated {
  /** The name of the uploader. */
  readonly uploader: string;
  /** The id of the upload. */
  readonly id: string;
  /** The route that created it, `Class.member`. */
  readonly route: string;
  /** The caller who started it, when there was one. */
  readonly owner?: string | undefined;
  /** The declared size (`Upload-Length`). */
  readonly lengthBytes: number;
  /** The decoded `Upload-Metadata` (`filename`, `filetype`, ...). */
  readonly metadata: Readonly<Record<string, string>>;
}

/**
 * An upload whose parts were put together and handed to its handler, stored as `done`: where the
 * file went (the key in the target bucket, the lookup of the file hook), never its bytes.
 */
export interface ChunkedUploadCompleted {
  /** The name of the uploader. */
  readonly uploader: string;
  /** The id of the upload. */
  readonly id: string;
  /** The route that created it, `Class.member`. */
  readonly route: string;
  /** The caller who started it, when there was one. */
  readonly owner?: string | undefined;
  /** How the file was handed over (`as` of the route). */
  readonly form: ChunkedFileForm;
  /** The file name the client declared (`filename` of `Upload-Metadata`). */
  readonly name?: string | undefined;
  /** The media type read from the content. */
  readonly mediaType: string;
  readonly sizeBytes: number;
  /** The decoded `Upload-Metadata`. */
  readonly metadata: Readonly<Record<string, string>>;
  /** `bucket`: the key of the stored object in the target bucket. */
  readonly key?: string;
  /** `bucket`: the name of the target bucket. */
  readonly bucket?: string;
  /** The file as the file service saved it, when the uploader has a file hook. */
  readonly lookup?: FileLookup;
}

/**
 * Uploads removed because they expired: the ids one sweep removed (never sent when it removed
 * none), or the one id a call found expired and removed.
 */
export interface ChunkedUploadsExpired {
  /** The name of the uploader. */
  readonly uploader: string;
  /** The ids of the removed uploads. */
  readonly ids: readonly string[];
}

/** The local events of an uploader and their data, by name. */
export interface ChunkedUploadEvents {
  readonly created: ChunkedUploadCreated;
  readonly completed: ChunkedUploadCompleted;
  readonly expired: ChunkedUploadsExpired;
}

/** A listener of an event of an uploader. */
export type ChunkedUploadListener<E extends keyof ChunkedUploadEvents> = (
  data: ChunkedUploadEvents[E],
) => Promise<void> | void;

/** The listeners of one uploader, by event. */
type Listeners = Map<keyof ChunkedUploadEvents, Set<(data: never) => Promise<void> | void>>;

/**
 * The local events of the uploaders, in this process only: listeners by uploader and event, and
 * the counters of `chunkedMetrics` moved with every event.
 */
class UploadEvents {
  private readonly _listeners = new WeakMap<ChunkedUploader, Listeners>();

  /** Adds a listener of the uploader's event; returns what removes it. */
  on<E extends keyof ChunkedUploadEvents>(
    uploader: ChunkedUploader,
    event: E,
    listener: ChunkedUploadListener<E>,
  ): () => void {
    let own = this._listeners.get(uploader);
    if (own === undefined) {
      own = new Map();
      this._listeners.set(uploader, own);
    }
    const set = own.get(event) ?? new Set();
    set.add(listener);
    own.set(event, set);
    return () => {
      set.delete(listener);
    };
  }

  /**
   * Counts the event and calls its listeners, all at once, after the state was stored; resolves
   * when every one is done. A listener that fails is logged and the others go on; it never
   * rejects, so it never fails an upload or a sweep.
   */
  async emit<E extends keyof ChunkedUploadEvents>(
    uploader: ChunkedUploader,
    event: E,
    data: ChunkedUploadEvents[E],
  ): Promise<void> {
    try {
      chunkedMetrics.count(uploader.name, event, this._sizeOf(data));
    } catch (e) {
      // A metrics package that refuses the counter (a name taken by another kind) never fails an upload.
      log.error('a counter of the chunked uploads failed', BaseError.cast(e), {
        uploader: uploader.name,
        event,
      });
    }
    const set = this._listeners.get(uploader)?.get(event);
    if (set === undefined || set.size === 0) {
      return;
    }
    await Promise.all(
      [...set].map(async (listener) => {
        try {
          await (listener as ChunkedUploadListener<E>)(data);
        } catch (e) {
          log.error('a listener of a chunked upload event failed', BaseError.cast(e), {
            uploader: uploader.name,
            event,
          });
        }
      }),
    );
  }

  /** The data of `created`, from the stored record. */
  createdOf(record: ChunkedUploadRecord): ChunkedUploadCreated {
    return {
      uploader: record.uploader,
      id: record.id,
      route: record.route,
      owner: record.owner,
      lengthBytes: record.lengthBytes,
      metadata: record.metadata,
    };
  }

  /** The data of `completed`, from the record and the file handed over; never its bytes. */
  completedOf(record: ChunkedUploadRecord, file: ChunkedFile): ChunkedUploadCompleted {
    return {
      uploader: record.uploader,
      id: record.id,
      route: record.route,
      owner: record.owner,
      form: file.form,
      name: file.name,
      mediaType: file.mediaType,
      sizeBytes: file.sizeBytes,
      metadata: record.metadata,
      ...(file.key === undefined ? {} : { key: file.key }),
      ...(file.bucket === undefined ? {} : { bucket: file.bucket }),
      ...(file.lookup === undefined ? {} : { lookup: file.lookup }),
    };
  }

  /** How many uploads an event is about: the ids of `expired`, one for the others. */
  private _sizeOf(data: ChunkedUploadEvents[keyof ChunkedUploadEvents]): number {
    return 'ids' in data ? data.ids.length : 1;
  }
}

/** The local events of the uploaders of the process. */
export const uploadEvents = new UploadEvents();
