import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { CsvFormat, type ExportCell } from '@leyyo/file-download';

/** The text of a CSV file of the rows. */
async function csv(format: CsvFormat, rows: ExportCell[][]): Promise<string> {
  async function* source(): AsyncGenerator<readonly ExportCell[]> {
    for (const row of rows) {
      yield await Promise.resolve(row);
    }
  }
  const out: Uint8Array[] = [];
  for await (const chunk of format.write(['No', 'Note'], source())) {
    out.push(chunk);
  }
  return Buffer.concat(out).toString('utf8');
}

describe('CsvFormat', () => {
  test('[file-t91] writes RFC 4180 with a BOM and CRLF, quotes what it must, keeps formulas out, dates in UTC', async () => {
    const text = await csv(CsvFormat.create({ rowsPerChunk: 1 }), [
      [1, 'plain'],
      [2.5, 'a,b'],
      [true, 'say "hi"\nthere'],
      [null, '=HYPERLINK("x")'],
      [-3, '+1'],
      [new Date('2026-11-27T14:30:05.000Z'), undefined],
    ]);
    assert.equal(
      text,
      '﻿No,Note\r\n1,plain\r\n2.5,"a,b"\r\ntrue,"say ""hi""\nthere"\r\n,"\'=HYPERLINK(""x"")"\r\n-3,\'+1\r\n2026-11-27T14:30:05.000Z,\r\n',
    );
    const semicolon = await csv(
      CsvFormat.create({ delimiter: ';', hasBom: false, isFormulaSafe: false }),
      [['a;b', '=1']],
    );
    assert.equal(semicolon, 'No;Note\r\n"a;b";=1\r\n');
    assert.throws(() => CsvFormat.create({ delimiter: 'x' as ',' }), DeveloperError);
    assert.throws(() => CsvFormat.create({ rowsPerChunk: 0 }), DeveloperError);
  });
});
