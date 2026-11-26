import { crc32 } from 'node:zlib';
import { DeveloperError } from '@leyyo/core';

/** An entry of an archive read back. */
export interface ZipReadEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Whether the entry used ZIP64 fields. */
  readonly isZip64: boolean;
}

/**
 * Reads the stored entries of an archive back, for tests only (`prv.6.8`): from the central
 * directory (ZIP64 too), each entry's bytes checked against its CRC-32. It reads what `zipWriter`
 * writes (stored entries), not compressed ones.
 */
export interface ZipReader {
  /**
   * The entries of the archive, in their order.
   * @throws {DeveloperError} `leyyo.file.download.zip-unreadable` for an archive it cannot read or
   * a CRC that does not match.
   */
  read(archive: Uint8Array): ZipReadEntry[];
}

class ZipReaderImpl implements ZipReader {
  read(archive: Uint8Array): ZipReadEntry[] {
    const buf = Buffer.from(archive.buffer, archive.byteOffset, archive.length);
    const endAt = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (endAt < 0) {
      throw this._fail('no end record');
    }
    let count = buf.readUInt16LE(endAt + 10);
    let start = buf.readUInt32LE(endAt + 16);
    const locatorAt = endAt - 20;
    if (locatorAt >= 0 && buf.readUInt32LE(locatorAt) === 0x07064b50) {
      const recordAt = Number(buf.readBigUInt64LE(locatorAt + 8));
      count = Number(buf.readBigUInt64LE(recordAt + 32));
      start = Number(buf.readBigUInt64LE(recordAt + 48));
    }
    const entries: ZipReadEntry[] = [];
    let at = start;
    for (let index = 0; index < count; index++) {
      if (buf.readUInt32LE(at) !== 0x02014b50) {
        throw this._fail('a central header is missing');
      }
      const crc = buf.readUInt32LE(at + 16);
      let size = buf.readUInt32LE(at + 24);
      const nameLength = buf.readUInt16LE(at + 28);
      const extraLength = buf.readUInt16LE(at + 30);
      const commentLength = buf.readUInt16LE(at + 32);
      let offset = buf.readUInt32LE(at + 42);
      const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
      let extraAt = at + 46 + nameLength;
      let isZip64 = false;
      const extraEnd = extraAt + extraLength;
      while (extraAt < extraEnd) {
        const id = buf.readUInt16LE(extraAt);
        const length = buf.readUInt16LE(extraAt + 2);
        if (id === 0x0001) {
          isZip64 = true;
          let field = extraAt + 4;
          if (size === 0xffffffff) {
            size = Number(buf.readBigUInt64LE(field));
            field += 16;
          }
          if (offset === 0xffffffff) {
            offset = Number(buf.readBigUInt64LE(field));
          }
        }
        extraAt += 4 + length;
      }
      const localNames = buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
      const dataAt = offset + 30 + localNames;
      const bytes = new Uint8Array(buf.subarray(dataAt, dataAt + size));
      if (crc32(bytes) >>> 0 !== crc) {
        throw this._fail(`the CRC of ${name} does not match`);
      }
      entries.push({ name, bytes, isZip64 });
      at = extraEnd + commentLength;
    }
    return entries;
  }

  private _fail(reason: string): DeveloperError {
    return new DeveloperError(
      'leyyo.file.download.zip-unreadable',
      `The archive cannot be read: ${reason}`,
      {
        reason,
      },
    );
  }
}

/** Reads archives back in tests: `zipReader.read(bytes)`. */
export const zipReader: ZipReader = new ZipReaderImpl();
