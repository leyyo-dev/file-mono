import type {
  ChunkedUploadAnswer,
  ChunkedUploadMultipart,
  ChunkedUploadRecord,
  ChunkedUploadState,
} from '@leyyo/file-chunked';
import type { DocumentValue } from '@leyyo/document';

/**
 * An upload record as a document of `chunked_uploads` and back: the fields of the record, the
 * metadata, the kept answer and the multipart upload as JSON text (a metadata name the client
 * chose never becomes a field name of the store).
 */
class UploadDocument {
  /** The document of a record; the metadata and the answer as JSON text, keyed by any name. */
  valueOf(record: ChunkedUploadRecord): DocumentValue {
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

  /** A record of a document. */
  recordOf(value: DocumentValue): ChunkedUploadRecord {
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

  /** An optional number of a document field. */
  numberOf(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
  }

  /** An optional text of a document field. */
  textOf(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }
}

/** The conversion of upload records to documents and back. */
export const uploadDocument = new UploadDocument();
