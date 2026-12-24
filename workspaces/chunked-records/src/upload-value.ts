import type { StoreValue } from '@leyyo/record';
import type {
  ChunkedUploadAnswer,
  ChunkedUploadMultipart,
  ChunkedUploadRecord,
  ChunkPart,
  ChunkedUploadState,
} from '@leyyo/file-chunked';

/**
 * An upload record as a system record of `leyyo_file_uploads` and back: the fields of the record,
 * the metadata, the kept answer and the multipart upload as JSON text (a metadata name the client
 * chose never becomes a field name of the store), with the store's own fields: `lastNonce`, the
 * last chunk of its chain, `lastPart`, the last part written to the bucket without the store, and
 * `keptUntilMs`, the TTL of a `done` upload.
 */
class UploadValue {
  /** The value of a record; the metadata, the answer and the multipart upload as JSON text. */
  of(record: ChunkedUploadRecord): StoreValue {
    return {
      id: record.id,
      uploader: record.uploader,
      route: record.route,
      ...(record.owner === undefined ? {} : { owner: record.owner }),
      callerKey: record.callerKey,
      lengthBytes: record.lengthBytes,
      offsetBytes: record.offsetBytes,
      metadata: JSON.stringify(record.metadata),
      ...(record.rawMetadata === undefined ? {} : { rawMetadata: record.rawMetadata }),
      state: record.state,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
      ...(record.claimedUntilMs === undefined ? {} : { claimedUntilMs: record.claimedUntilMs }),
      ...(record.lastStartBytes === undefined ? {} : { lastStartBytes: record.lastStartBytes }),
      ...(record.lastDigest === undefined ? {} : { lastDigest: record.lastDigest }),
      ...(record.answer === undefined ? {} : { answer: JSON.stringify(record.answer) }),
      ...(record.multipart === undefined ? {} : { multipart: JSON.stringify(record.multipart) }),
    };
  }

  /** The upload record of a value. */
  recordOf(value: StoreValue): ChunkedUploadRecord {
    const metadata: Record<string, string> = {};
    const parsed = JSON.parse(this.textOf(value['metadata']) ?? '{}') as Record<string, unknown>;
    for (const [key, text] of Object.entries(parsed)) {
      if (typeof text === 'string') {
        Object.defineProperty(metadata, key, { value: text, enumerable: true });
      }
    }
    return {
      id: String(value['id']),
      uploader: String(value['uploader']),
      route: String(value['route']),
      owner: this.textOf(value['owner']),
      callerKey: String(value['callerKey']),
      lengthBytes: Number(value['lengthBytes']),
      offsetBytes: Number(value['offsetBytes']),
      metadata,
      rawMetadata: this.textOf(value['rawMetadata']),
      state: String(value['state']) as ChunkedUploadState,
      createdAtMs: Number(value['createdAtMs']),
      expiresAtMs: Number(value['expiresAtMs']),
      claimedUntilMs: this.numberOf(value['claimedUntilMs']),
      completionClaim: this.textOf(value['completionClaim']),
      lastStartBytes: this.numberOf(value['lastStartBytes']),
      lastDigest: this.textOf(value['lastDigest']),
      answer: this._answerOf(value['answer']),
      multipart: this.multipartOf(value['multipart']),
    };
  }

  /** The multipart upload of a field, or `undefined` when there is none or it is not one. */
  multipartOf(value: unknown): ChunkedUploadMultipart | undefined {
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

  /** The kept part of a field (JSON text), or `undefined` when there is none or it is not one. */
  partOf(value: unknown): ChunkPart | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const parsed = JSON.parse(value) as Partial<Record<keyof ChunkPart, unknown>>;
    const partNumber = this.numberOf(parsed.partNumber);
    const etag = this.textOf(parsed.etag);
    const sizeBytes = this.numberOf(parsed.sizeBytes);
    const endBytes = this.numberOf(parsed.endBytes);
    return partNumber === undefined ||
      etag === undefined ||
      sizeBytes === undefined ||
      endBytes === undefined
      ? undefined
      : { partNumber, etag, sizeBytes, endBytes };
  }

  /** An optional number of a field. */
  numberOf(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
  }

  /** An optional text of a field. */
  textOf(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }

  /** The kept answer of a field, or `undefined` when there is none or it is not one. */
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
}

/** The conversion of upload records to system records and back. */
export const uploadValue = new UploadValue();
