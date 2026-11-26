import { errorHeaders } from '@leyyo/core';
import { FileRangeError } from '@leyyo/server';

/** A part of a file: both ends included, from 0. */
export interface ByteRange {
  readonly startBytes: number;
  readonly endBytes: number;
}

/** One `bytes=` range spec: `0-99`, `100-`, `-50`. */
const SPEC = /^(\d*)-(\d*)$/;

/** The `Range` and the conditional headers of a download (RFC 9110). */
export interface ByteRanges {
  /**
   * The part of a file of `sizeBytes` a `Range` header asks for, or `undefined` for the whole
   * file: no header, another unit than `bytes`, a header that does not parse, or several ranges
   * (answered whole, which RFC 9110 allows, rather than as `multipart/byteranges`).
   * @throws {FileRangeError} 416 with `Content-Range: bytes *\/{size}` when the range starts
   * after the end of the file (an empty file has no range).
   * @see RFC 9110 14.2
   */
  parse(header: string | undefined, sizeBytes: number): ByteRange | undefined;
  /** `Content-Range` of a part: `bytes 0-99/1000`. */
  contentRange(range: ByteRange, sizeBytes: number): string;
  /**
   * Whether `If-None-Match` names the entity tag (weak comparison, `*` matches any): the answer
   * is then 304.
   * @see RFC 9110 13.1.2
   */
  isNotModified(ifNoneMatch: string | undefined, etag: string): boolean;
  /**
   * Whether `If-Range` lets the range through: missing, or the same strong entity tag. A date or
   * another tag sends the whole file.
   * @see RFC 9110 13.1.5
   */
  isRangeValid(ifRange: string | undefined, etag: string): boolean;
}

class ByteRangesImpl implements ByteRanges {
  parse(header: string | undefined, sizeBytes: number): ByteRange | undefined {
    if (header === undefined) {
      return undefined;
    }
    const spec = this._spec(header);
    if (spec === undefined) {
      return undefined;
    }
    const [first, last] = spec;
    const range =
      first === ''
        ? this._suffix(header, Number(last), sizeBytes)
        : this._span(Number(first), last === '' ? undefined : Number(last), sizeBytes);
    if (range === undefined) {
      return undefined;
    }
    if (range.startBytes >= sizeBytes || sizeBytes === 0) {
      throw this._unsatisfiable(header, sizeBytes);
    }
    return range;
  }

  /** The two ends of the one range of a header, as written; `undefined` for any other header. */
  private _spec(header: string): readonly [string, string] | undefined {
    const specs = /^\s*bytes\s*=\s*(.+)$/i
      .exec(header)?.[1]
      ?.split(',')
      .map((s) => s.trim());
    const spec = specs?.length === 1 ? SPEC.exec(specs[0] ?? '') : null;
    const first = spec?.[1] ?? '';
    const last = spec?.[2] ?? '';
    return spec === null || (first === '' && last === '') ? undefined : [first, last];
  }

  /**
   * The last `count` bytes.
   * @throws {FileRangeError} for `-0`.
   */
  private _suffix(header: string, count: number, sizeBytes: number): ByteRange {
    if (count === 0) {
      throw this._unsatisfiable(header, sizeBytes);
    }
    return { startBytes: Math.max(0, sizeBytes - count), endBytes: sizeBytes - 1 };
  }

  /** From `start` to `end` (the end of the file when missing); `undefined` when it ends first. */
  private _span(start: number, end: number | undefined, sizeBytes: number): ByteRange | undefined {
    if (end !== undefined && end < start) {
      return undefined;
    }
    return { startBytes: start, endBytes: Math.min(end ?? sizeBytes - 1, sizeBytes - 1) };
  }

  contentRange(range: ByteRange, sizeBytes: number): string {
    return `bytes ${String(range.startBytes)}-${String(range.endBytes)}/${String(sizeBytes)}`;
  }

  isNotModified(ifNoneMatch: string | undefined, etag: string): boolean {
    if (ifNoneMatch === undefined) {
      return false;
    }
    const own = this._opaque(etag);
    return ifNoneMatch
      .split(',')
      .map((t) => t.trim())
      .some((t) => t === '*' || this._opaque(t) === own);
  }

  isRangeValid(ifRange: string | undefined, etag: string): boolean {
    if (ifRange === undefined) {
      return true;
    }
    const given = ifRange.trim();
    return !given.startsWith('W/') && !etag.startsWith('W/') && given === etag;
  }

  /** The tag without `W/`, for the weak comparison. */
  private _opaque(tag: string): string {
    return tag.replace(/^W\//, '');
  }

  private _unsatisfiable(header: string, sizeBytes: number): FileRangeError {
    return errorHeaders.set(new FileRangeError({ range: header, sizeBytes }), {
      'Content-Range': `bytes */${String(sizeBytes)}`,
    });
  }
}

/** The `Range` and conditional headers of a download. */
export const byteRanges: ByteRanges = new ByteRangesImpl();
