import { crc32 } from 'node:zlib';

/**
 * The digest of one chunk as its bytes arrive: what tells the repeat of the last chunk apart from
 * another chunk at its offset (`lastDigest` of the record). A CRC-32, not a SHA-256: it only
 * guards against a client that sends other bytes at the same offset and length, never against an
 * attacker (only the upload's owner may send its chunks), and it costs about a tenth (0.27 ms
 * against 3 ms for 8 MiB on Node.js 24, Apple M3 Max, 2026-12-26; nvl-1056).
 * @see RFC 1952 8 (the CRC-32 of gzip, `zlib.crc32` of Node.js)
 */
export interface ChunkDigest {
  /** Counts `bytes` in; gives the digest itself, to chain. */
  update(bytes: Uint8Array): ChunkDigest;
  /** A digest that goes on from this one alone. */
  copy(): ChunkDigest;
  /** The digest of the bytes counted so far, as 8 hexadecimal digits. */
  digest(encoding: 'hex'): string;
}

class ChunkDigestImpl implements ChunkDigest {
  constructor(private _value = 0) {}

  update(bytes: Uint8Array): ChunkDigest {
    this._value = crc32(bytes, this._value);
    return this;
  }

  copy(): ChunkDigest {
    return new ChunkDigestImpl(this._value);
  }

  digest(): string {
    return this._value.toString(16).padStart(8, '0');
  }
}

/** A new digest of no bytes; each chunk takes its own. */
export function createChunkDigest(): ChunkDigest {
  return new ChunkDigestImpl();
}
