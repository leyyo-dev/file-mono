import { crc32 } from 'node:zlib';
import { DeveloperError } from '@leyyo/core';
import { ZipEntrySizeError } from '../errors/zip-entry-size.error.ts';

/** The largest value of a 32-bit field; at or above it a field moves to ZIP64. */
const MAX_32 = 0xffffffff;
/** The most entries the end record counts without ZIP64. */
const MAX_16 = 0xffff;
/** Bit 3 (sizes and CRC in a data descriptor) and bit 11 (UTF-8 names). */
const FLAGS = 0x0808;
/** Version 4.5: ZIP64; 2.0: stored files with data descriptors. */
const VERSION_ZIP64 = 45;
const VERSION_PLAIN = 20;
/** Made by Unix (3), so the mode in the external attributes is read. */
const MADE_BY = (3 << 8) | VERSION_ZIP64;
/** `-rw-r--r--` of a regular file, in the upper half of the external attributes. */
const FILE_MODE = 0o100644;
/** The longest entry name in UTF-8 bytes (the field has 16 bits). */
const MAX_NAME_BYTES = 0xffff;

/** One file of an archive. */
export interface ZipEntry {
  /** Its path inside the archive, `/` between folders; unique within the archive. */
  readonly name: string;
  /** Its bytes, read once, in order, when the archive reaches it. */
  readonly content: AsyncIterable<Uint8Array> | Uint8Array;
  /**
   * Its size when known: below 4 GiB the entry is written without ZIP64 (which some old tools
   * cannot read); unknown, it is written with ZIP64 unless the writer says otherwise. A content
   * of another size fails the archive (`ZipEntrySizeError`).
   */
  readonly sizeBytes?: number;
  /** Its time; the time the archive is written by default. */
  readonly modifiedAt?: Date;
}

/** How an archive is written. */
export interface ZipWriteOptions {
  /**
   * `auto` (the default): ZIP64 where a size or an offset needs it, or the size is unknown.
   * `never`: never; an entry or an archive that reaches 4 GiB fails (`ZipEntrySizeError`).
   * An XLSX package takes `never`: its readers expect plain zip.
   */
  readonly zip64?: 'auto' | 'never';
}

/** An entry as the central directory needs it. */
interface Written {
  readonly name: Uint8Array;
  readonly crc: number;
  readonly sizeBytes: number;
  readonly offset: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly isZip64: boolean;
}

/**
 * Writes zip archives as a stream: each entry's bytes pass through once, never all in memory.
 * Store only (no compression): the files of a download are mostly compressed already (images,
 * video, PDF, office files), and a stored entry costs no CPU; ZIP64 where a size or an offset
 * reaches 4 GiB.
 * @see https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT (APPNOTE 6.3.10)
 */
export interface ZipWriter {
  /**
   * The bytes of an archive of the entries, in their order; the next entry is read only when the
   * reader took the bytes of the one before.
   * @throws {DeveloperError} `leyyo.file.download.zip-name` for an empty, too long or repeated
   * name, or one that is not a relative path (`../x`, `/x`, `C:x`, `a\\b`: zip slip).
   * @throws {ZipEntrySizeError} when an entry's content is not of its `sizeBytes`, or passes 4 GiB
   * with `zip64: 'never'`.
   */
  write(
    entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>,
    options?: ZipWriteOptions,
  ): AsyncGenerator<Uint8Array>;
}

class ZipWriterImpl implements ZipWriter {
  async *write(
    entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>,
    options: ZipWriteOptions = {},
  ): AsyncGenerator<Uint8Array> {
    const mayZip64 = (options.zip64 ?? 'auto') === 'auto';
    const written: Written[] = [];
    const names = new Set<string>();
    let offset = 0;
    for await (const entry of entries) {
      const name = this._name(entry.name, names);
      const at = entry.modifiedAt ?? new Date();
      const isZip64 =
        mayZip64 &&
        (entry.sizeBytes === undefined || entry.sizeBytes >= MAX_32 || offset >= MAX_32);
      if (!mayZip64 && offset >= MAX_32) {
        throw new ZipEntrySizeError({ name: entry.name, sizeBytes: offset });
      }
      const { dosTime, dosDate } = this._dos(at);
      const local = this._local(name, dosTime, dosDate, isZip64);
      yield local;
      const sum = { crc: 0, sizeBytes: 0 };
      yield* this._content(entry, isZip64, sum);
      const { crc, sizeBytes } = sum;
      yield this._descriptor(crc, sizeBytes, isZip64);
      written.push({ name, crc, sizeBytes, offset, dosTime, dosDate, isZip64 });
      offset += local.length + sizeBytes + (isZip64 ? 24 : 16);
    }
    yield* this._end(written, offset, mayZip64);
  }

  /**
   * The bytes of an entry, counted into `sum` (its CRC-32 and size).
   * @yields {Uint8Array} Each non-empty chunk.
   * @throws {ZipEntrySizeError} past 4 GiB without ZIP64, or of another size than given.
   */
  private async *_content(
    entry: ZipEntry,
    isZip64: boolean,
    sum: { crc: number; sizeBytes: number },
  ): AsyncGenerator<Uint8Array> {
    for await (const chunk of this._chunks(entry.content)) {
      sum.crc = crc32(chunk, sum.crc);
      sum.sizeBytes += chunk.length;
      if (!isZip64 && sum.sizeBytes >= MAX_32) {
        throw new ZipEntrySizeError({ name: entry.name, sizeBytes: sum.sizeBytes });
      }
      yield chunk;
    }
    if (entry.sizeBytes !== undefined && entry.sizeBytes !== sum.sizeBytes) {
      throw new ZipEntrySizeError({ name: entry.name, sizeBytes: sum.sizeBytes });
    }
  }

  /** The MS-DOS time and date of a moment, in UTC (2-second steps, from 1980). */
  private _dos(at: Date): { readonly dosTime: number; readonly dosDate: number } {
    return {
      dosTime: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
      dosDate:
        (Math.max(0, at.getUTCFullYear() - 1980) << 9) |
        ((at.getUTCMonth() + 1) << 5) |
        at.getUTCDate(),
    };
  }

  /**
   * Whether a name is a relative POSIX path: segments split by `/`, none empty, `.` or `..`, no
   * backslash, no drive (`C:`), no control character.
   */
  private _isSafe(name: string): boolean {
    if (name.includes('\\') || /^[a-zA-Z]:/.test(name)) {
      return false;
    }
    for (const char of name) {
      const code = char.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) {
        return false;
      }
    }
    return name.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
  }

  /**
   * The UTF-8 bytes of a name, checked: a relative POSIX path, so a client that unpacks the archive
   * never writes outside its folder (zip slip, file-174).
   */
  private _name(name: string, seen: Set<string>): Uint8Array {
    const bytes = new TextEncoder().encode(name);
    if (name === '' || bytes.length > MAX_NAME_BYTES || seen.has(name)) {
      throw new DeveloperError(
        'leyyo.file.download.zip-name',
        `An entry of a zip is named "${name.slice(0, 80)}": empty, too long or used already`,
        {
          name: name.slice(0, 80),
          hint: 'An archive needs a name per entry, unique, of at most 65,535 bytes.',
          fix: 'Name each entry once; fileNames.unique of @leyyo/file makes a repeated name unique.',
        },
      );
    }
    if (!this._isSafe(name)) {
      throw new DeveloperError(
        'leyyo.file.download.zip-name',
        `An entry of a zip is named "${name.slice(0, 80)}": not a relative path inside the archive`,
        {
          name: name.slice(0, 80),
          hint: 'A name with "..", a leading "/", a drive ("C:"), a backslash, an empty segment or a control character lets a client that unpacks the archive write outside its folder (zip slip).',
          fix: 'Use a relative path of "/"-separated segments (photos/a.png); a name made from user input goes through fileNames of @leyyo/file first.',
        },
      );
    }
    seen.add(name);
    return bytes;
  }

  /**
   * The content as chunks.
   * @yields {Uint8Array} Each non-empty chunk.
   */
  private async *_chunks(
    content: AsyncIterable<Uint8Array> | Uint8Array,
  ): AsyncGenerator<Uint8Array> {
    if (content instanceof Uint8Array) {
      yield content;
      return;
    }
    for await (const chunk of content) {
      if (chunk.length > 0) {
        yield chunk;
      }
    }
  }

  /** The local file header; sizes and CRC follow in the data descriptor. */
  private _local(name: Uint8Array, dosTime: number, dosDate: number, isZip64: boolean): Uint8Array {
    const extra = isZip64 ? 20 : 0;
    const out = Buffer.alloc(30 + name.length + extra);
    out.writeUInt32LE(0x04034b50, 0);
    out.writeUInt16LE(isZip64 ? VERSION_ZIP64 : VERSION_PLAIN, 4);
    out.writeUInt16LE(FLAGS, 6);
    out.writeUInt16LE(0, 8);
    out.writeUInt16LE(dosTime, 10);
    out.writeUInt16LE(dosDate, 12);
    // CRC and sizes are 0 here (bit 3); with ZIP64 the sizes are 0xFFFFFFFF and the extra holds 0.
    out.writeUInt32LE(0, 14);
    out.writeUInt32LE(isZip64 ? MAX_32 : 0, 18);
    out.writeUInt32LE(isZip64 ? MAX_32 : 0, 22);
    out.writeUInt16LE(name.length, 26);
    out.writeUInt16LE(extra, 28);
    out.set(name, 30);
    if (isZip64) {
      const at = 30 + name.length;
      out.writeUInt16LE(0x0001, at);
      out.writeUInt16LE(16, at + 2);
    }
    return out;
  }

  /** The data descriptor after an entry's bytes. */
  private _descriptor(crc: number, sizeBytes: number, isZip64: boolean): Uint8Array {
    const out = Buffer.alloc(isZip64 ? 24 : 16);
    out.writeUInt32LE(0x08074b50, 0);
    out.writeUInt32LE(crc >>> 0, 4);
    if (isZip64) {
      out.writeBigUInt64LE(BigInt(sizeBytes), 8);
      out.writeBigUInt64LE(BigInt(sizeBytes), 16);
    } else {
      out.writeUInt32LE(sizeBytes, 8);
      out.writeUInt32LE(sizeBytes, 12);
    }
    return out;
  }

  /**
   * The central directory and the end records.
   * @yields {Uint8Array} The central headers, then the end records.
   */
  private *_end(
    entries: readonly Written[],
    start: number,
    mayZip64: boolean,
  ): Generator<Uint8Array> {
    let size = 0;
    for (const entry of entries) {
      const header = this._central(entry);
      size += header.length;
      yield header;
    }
    const needsZip64 = entries.length >= MAX_16 || start >= MAX_32 || size >= MAX_32;
    if (needsZip64 && !mayZip64) {
      throw new ZipEntrySizeError({ name: '', sizeBytes: start + size });
    }
    if (needsZip64) {
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(MADE_BY, 12);
      record.writeUInt16LE(VERSION_ZIP64, 14);
      record.writeBigUInt64LE(BigInt(entries.length), 24);
      record.writeBigUInt64LE(BigInt(entries.length), 32);
      record.writeBigUInt64LE(BigInt(size), 40);
      record.writeBigUInt64LE(BigInt(start), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(start + size), 8);
      locator.writeUInt32LE(1, 16);
      yield record;
      yield locator;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(entries.length, MAX_16), 8);
    end.writeUInt16LE(Math.min(entries.length, MAX_16), 10);
    end.writeUInt32LE(Math.min(size, MAX_32), 12);
    end.writeUInt32LE(Math.min(start, MAX_32), 16);
    yield end;
  }

  /** The central directory header of an entry. */
  private _central(entry: Written): Uint8Array {
    const bigSize = entry.isZip64 || entry.sizeBytes >= MAX_32;
    const bigOffset = entry.offset >= MAX_32;
    const extra = bigSize || bigOffset ? 4 + (bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
    const out = Buffer.alloc(46 + entry.name.length + extra);
    out.writeUInt32LE(0x02014b50, 0);
    out.writeUInt16LE(MADE_BY, 4);
    out.writeUInt16LE(entry.isZip64 || bigOffset ? VERSION_ZIP64 : VERSION_PLAIN, 6);
    out.writeUInt16LE(FLAGS, 8);
    out.writeUInt16LE(0, 10);
    out.writeUInt16LE(entry.dosTime, 12);
    out.writeUInt16LE(entry.dosDate, 14);
    out.writeUInt32LE(entry.crc >>> 0, 16);
    out.writeUInt32LE(bigSize ? MAX_32 : entry.sizeBytes, 20);
    out.writeUInt32LE(bigSize ? MAX_32 : entry.sizeBytes, 24);
    out.writeUInt16LE(entry.name.length, 28);
    out.writeUInt16LE(extra, 30);
    out.writeUInt32LE((FILE_MODE << 16) >>> 0, 38);
    out.writeUInt32LE(bigOffset ? MAX_32 : entry.offset, 42);
    out.set(entry.name, 46);
    if (extra > 0) {
      let at = 46 + entry.name.length;
      out.writeUInt16LE(0x0001, at);
      out.writeUInt16LE(extra - 4, at + 2);
      at += 4;
      if (bigSize) {
        out.writeBigUInt64LE(BigInt(entry.sizeBytes), at);
        out.writeBigUInt64LE(BigInt(entry.sizeBytes), at + 8);
        at += 16;
      }
      if (bigOffset) {
        out.writeBigUInt64LE(BigInt(entry.offset), at);
      }
    }
    return out;
  }
}

/**
 * Writes zip archives as a stream, store only:
 * `zipWriter.write([{ name: 'a.png', content: stream, sizeBytes: 1024 }])`.
 */
export const zipWriter: ZipWriter = new ZipWriterImpl();
