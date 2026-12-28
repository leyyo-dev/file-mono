import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { runtimeInfo } from '@leyyo/core';
import { fileNames, DOWNLOAD_NAME_MAX_LENGTH } from '@leyyo/file';

const NOW = new Date('2026-11-27T14:30:05.123Z');

afterEach(() => {
  runtimeInfo.$testReset();
});

describe('fileNames', () => {
  test('[file-t76] takes the first name given: the decorator, the handler, the lookup, then a made one in UTC', () => {
    runtimeInfo.use({ name: '@acme/orders-api' });
    const of = (given?: string, handler?: string, lookup?: string): string =>
      fileNames.of({ given, handler, lookup, mediaType: 'application/pdf', now: NOW });
    assert.equal(of('fixed.pdf', 'handler.pdf', 'lookup.pdf'), 'fixed.pdf');
    assert.equal(of(undefined, 'handler.pdf', 'lookup.pdf'), 'handler.pdf');
    assert.equal(of('  ', '../', 'lookup.pdf'), 'lookup.pdf');
    assert.equal(of(), 'orders-api-20261127-143005.pdf');
    assert.equal(
      fileNames.of({ mediaType: 'application/x-unknown', now: NOW }),
      'orders-api-20261127-143005.bin',
    );
  });

  test('[file-t77] cleans a name: no path, no control or bidirectional characters, no leading dots, at most 200 characters', () => {
    assert.equal(fileNames.clean('C:\\Users\\x\\..\\report.pdf'), 'report.pdf');
    assert.equal(fileNames.clean('/etc/passwd'), 'passwd');
    assert.equal(fileNames.clean('a\r\nb\u0000.txt'), 'ab.txt');
    assert.equal(fileNames.clean('invoice\u202Efdp.exe'), 'invoicefdp.exe');
    assert.equal(fileNames.clean('...hidden'), 'hidden');
    assert.equal(fileNames.clean('..'), undefined);
    const long = fileNames.clean(`${'ç'.repeat(300)}.xlsx`) ?? '';
    assert.equal(Array.from(long).length, DOWNLOAD_NAME_MAX_LENGTH);
    assert.ok(long.endsWith('.xlsx'));
  });

  test("[file-t78] gives the media type its extension: added when missing or unknown, put in place of another type's, unique in a list", () => {
    assert.equal(fileNames.withExtension('report', 'application/pdf'), 'report.pdf');
    assert.equal(fileNames.withExtension('photo.JPEG', 'image/jpeg'), 'photo.JPEG');
    assert.equal(fileNames.withExtension('report.pdf', 'image/png'), 'report.png');
    assert.equal(fileNames.withExtension('v1.2 notes', 'text/plain'), 'v1.2 notes.txt');
    assert.equal(fileNames.withExtension('data.custom', 'application/octet-stream'), 'data.custom');
    const taken = new Set<string>();
    assert.deepEqual(
      ['a.png', 'A.png', 'a.png', 'b.png'].map((n) => fileNames.unique(n, taken)),
      ['a.png', 'A (2).png', 'a (3).png', 'b.png'],
    );
    const long = `${'x'.repeat(196)}.png`;
    const set = new Set<string>();
    fileNames.unique(long, set);
    const second = fileNames.unique(long, set);
    assert.equal(second.length, DOWNLOAD_NAME_MAX_LENGTH);
    assert.ok(second.endsWith(' (2).png'));
  });
});
