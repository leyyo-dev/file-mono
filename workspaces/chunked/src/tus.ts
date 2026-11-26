import { UploadLengthInvalidError } from './errors/upload-length-invalid.error.ts';
import { UploadMetadataInvalidError } from './errors/upload-metadata-invalid.error.ts';
import { UploadOffsetInvalidError } from './errors/upload-offset-invalid.error.ts';

/** The version of the tus protocol the routes speak. */
export const TUS_VERSION = '1.0.0';

/** The extensions the routes support (`Tus-Extension`). */
export const TUS_EXTENSIONS = 'creation,expiration,termination';

/** The media type of a chunk. */
export const CHUNK_MEDIA_TYPE = 'application/offset+octet-stream';

/** The most keys of an `Upload-Metadata`. */
const MAX_METADATA_KEYS = 64;

/** The longest `Upload-Metadata` header, 8 KiB. */
const MAX_METADATA_CHARS = 8192;

/** A key of `Upload-Metadata`: no space and no comma, printable ASCII. */
const METADATA_KEY = /^[\x21-\x2b\x2d-\x7e]+$/;

/** Base64 with padding, the encoding of a value of `Upload-Metadata`. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** A whole number of bytes: digits only, within the safe integers. */
const DIGITS = /^\d{1,15}$/;

/** Whether a text has a control character (C0 or DEL). */
function hasControl(text: string): boolean {
  for (const c of text) {
    const code = c.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** The decoded metadata of an upload and the header as it came. */
interface ParsedMetadata {
  readonly values: Readonly<Record<string, string>>;
  readonly raw: string | undefined;
}

/**
 * Reads the headers of the tus protocol.
 * @see https://tus.io/protocols/resumable-upload
 */
class TusHeaders {
  /**
   * `Upload-Metadata`: comma-separated `key base64value` pairs, keys unique, a value may be empty.
   * Values are decoded as UTF-8 and kept as text; a value with a control character is refused, so
   * it never reaches a header or a log line as it is.
   * @throws {UploadMetadataInvalidError} 400.
   */
  metadata(header: string | undefined): ParsedMetadata {
    if (header === undefined || header.trim() === '') {
      return { values: {}, raw: undefined };
    }
    if (header.length > MAX_METADATA_CHARS) {
      throw new UploadMetadataInvalidError({ maxChars: MAX_METADATA_CHARS });
    }
    const values: Record<string, string> = {};
    const pairs = header.split(',');
    if (pairs.length > MAX_METADATA_KEYS) {
      throw new UploadMetadataInvalidError({ maxKeys: MAX_METADATA_KEYS });
    }
    for (const pair of pairs) {
      const [key = '', value = '', ...rest] = pair.trim().split(' ');
      if (
        rest.length > 0 ||
        !METADATA_KEY.test(key) ||
        Object.hasOwn(values, key) ||
        !BASE64.test(value)
      ) {
        throw new UploadMetadataInvalidError();
      }
      const text = Buffer.from(value, 'base64').toString('utf8');
      if (hasControl(text)) {
        throw new UploadMetadataInvalidError();
      }
      Object.defineProperty(values, key, { value: text, enumerable: true });
    }
    return { values, raw: header };
  }

  /**
   * `Upload-Length` of a creation; a deferred length is refused.
   * @throws {UploadLengthInvalidError} 400.
   */
  length(header: string | undefined): number {
    if (header === undefined || !DIGITS.test(header.trim())) {
      throw new UploadLengthInvalidError();
    }
    return Number(header.trim());
  }

  /**
   * `Upload-Offset` of a chunk.
   * @throws {UploadOffsetInvalidError} 400.
   */
  offset(header: string | undefined): number {
    if (header === undefined || !DIGITS.test(header.trim())) {
      throw new UploadOffsetInvalidError();
    }
    return Number(header.trim());
  }

  /** An `Upload-Expires` value: the date of RFC 9110 (`Wed, 25 Jun 2014 16:00:00 GMT`). */
  expires(atMs: number): string {
    return new Date(atMs).toUTCString();
  }
}

/** Reads and writes the headers of the tus protocol. */
export const tusHeaders = new TusHeaders();
