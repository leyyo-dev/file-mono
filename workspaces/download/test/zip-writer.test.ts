import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeveloperError } from '@leyyo/core';
import { ZipEntrySizeError, zipWriter, type ZipEntry } from '@leyyo/file-download';
import { zipReader } from '@leyyo/file-download/testing';

/** The chunks of a text, one by one. */
async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    yield await Promise.resolve(Buffer.from(part));
  }
}

/** The bytes of an archive. */
async function archive(entries: ZipEntry[], zip64?: 'auto' | 'never'): Promise<Buffer> {
  const out: Uint8Array[] = [];
  for await (const chunk of zipWriter.write(entries, zip64 === undefined ? {} : { zip64 })) {
    out.push(chunk);
  }
  return Buffer.concat(out);
}

/** Whether the system's `unzip` is there to check an archive with another tool. */
const hasUnzip = spawnSync('unzip', ['-v']).status === 0;

describe('zipWriter', () => {
  test('[file-t89] writes stored entries with UTF-8 names, ZIP64 only for an unknown size, read back by the CRC and by unzip', async () => {
    const bytes = await archive([
      { name: 'a.txt', content: chunks('hello ', 'world'), sizeBytes: 11 },
      { name: 'klasör/çiçek.txt', content: Buffer.from('ç') },
      { name: 'empty.bin', content: chunks(), sizeBytes: 0 },
    ]);
    const entries = zipReader.read(bytes);
    assert.deepEqual(
      entries.map((e) => [e.name, Buffer.from(e.bytes).toString(), e.isZip64]),
      [
        ['a.txt', 'hello world', false],
        ['klasör/çiçek.txt', 'ç', true],
        ['empty.bin', '', false],
      ],
    );
    if (hasUnzip) {
      const dir = await mkdtemp(join(tmpdir(), 'leyyo-zip-'));
      try {
        await writeFile(join(dir, 'a.zip'), bytes);
        const checked = spawnSync('unzip', ['-t', join(dir, 'a.zip')], { encoding: 'utf8' });
        assert.equal(checked.status, 0, checked.stdout);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    // Without ZIP64 the unknown size is written in 32 bits.
    const plain = zipReader.read(await archive([{ name: 'x', content: chunks('x') }], 'never'));
    assert.equal(plain[0]?.isZip64, false);
  });

  test('[file-t90] fails an entry of another size than given, and a repeated or empty name', async () => {
    await assert.rejects(
      archive([{ name: 'a', content: chunks('abc'), sizeBytes: 2 }]),
      ZipEntrySizeError,
    );
    await assert.rejects(
      archive([
        { name: 'a', content: chunks('1') },
        { name: 'a', content: chunks('2') },
      ]),
      (e: unknown) => e instanceof DeveloperError && e.message.includes('used already'),
    );
    await assert.rejects(archive([{ name: '', content: chunks() }]), DeveloperError);
  });

  test('[file-t235] refuses a name that is not a relative path inside the archive (zip slip)', async () => {
    for (const name of [
      '../x',
      'a/../../x',
      '/etc/x',
      'C:x',
      'c:/x',
      'a\\b',
      './x',
      'a//b',
      'a/',
      'a\u0000b',
    ]) {
      await assert.rejects(
        archive([{ name, content: chunks('1') }]),
        (e: unknown) =>
          e instanceof DeveloperError &&
          e.code === 'leyyo.file.download.zip-name' &&
          e.message.includes('not a relative path'),
        name,
      );
    }
    const read = await archive([
      { name: 'photos/a.png', content: chunks('1') },
      { name: 'a..b.txt', content: chunks('2') },
    ]);
    assert.ok(read.length > 0);
  });
});
