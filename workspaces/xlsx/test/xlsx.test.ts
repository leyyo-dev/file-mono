import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { Get } from '@leyyo/common-http';
import { FileExport, type ExportCell } from '@leyyo/file-download';
import { zipReader } from '@leyyo/file-download/testing';
import { XlsxFormat } from '@leyyo/file-xlsx';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@Controller({ path: '/orders' })
class ExportController {
  @Get('/export')
  @FileExport({
    columns: [
      { key: 'no', header: (locale) => (locale === 'en' ? 'Order No' : 'No') },
      { key: 'total', header: 'Total' },
      { key: 'isPaid', header: 'Paid' },
      { key: 'at', header: 'At' },
    ],
    format: XlsxFormat.create({ sheetName: 'Orders' }),
    fileName: 'orders',
  })
  export(): AsyncGenerator<Record<string, ExportCell>> {
    return this._rows();
  }

  private async *_rows(): AsyncGenerator<Record<string, ExportCell>> {
    await Promise.resolve();
    yield { no: 'A&<1>', total: 12.5, isPaid: true, at: new Date(Date.UTC(1970, 0, 2)) };
    yield { no: 'bad\u0001char', total: Number.NaN, isPaid: false, at: null };
  }
}

/** The text of a part of a workbook. */
const partOf = (bytes: Uint8Array, name: string): string =>
  Buffer.from(zipReader.read(bytes).find((e) => e.name === name)?.bytes ?? []).toString('utf8');

let base = '';

beforeEach(async () => {
  config.load({ sources: [testTool.source({})] });
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  httpServer.mount({ controllers: [ExportController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}/orders`;
});

afterEach(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
});

describe('XlsxFormat', () => {
  test('[file-t95] streams a workbook over HTTP: its parts, the header row, values by type, escaped texts', async () => {
    const res = await fetch(`${base}/export`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), XLSX_TYPE);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename=orders.xlsx');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const entries = zipReader.read(bytes);
    assert.deepEqual(
      entries.map((e) => [e.name, e.isZip64]),
      [
        ['[Content_Types].xml', false],
        ['_rels/.rels', false],
        ['xl/workbook.xml', false],
        ['xl/_rels/workbook.xml.rels', false],
        ['xl/styles.xml', false],
        ['xl/worksheets/sheet1.xml', false],
      ],
    );
    assert.match(
      partOf(bytes, 'xl/workbook.xml'),
      /<sheet name="Orders" sheetId="1" r:id="rId1"\/>/,
    );
    const sheet = partOf(bytes, 'xl/worksheets/sheet1.xml');
    assert.match(
      sheet,
      /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/,
    );
    assert.ok(
      sheet.includes(
        '<c r="A1" t="inlineStr" s="1"><is><t xml:space="preserve">Order No</t></is></c>',
      ),
    );
    assert.ok(
      sheet.includes(
        '<c r="A2" t="inlineStr"><is><t xml:space="preserve">A&amp;&lt;1&gt;</t></is></c>',
      ),
    );
    assert.ok(
      sheet.includes(
        '<c r="B2"><v>12.5</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" s="2"><v>25570</v></c>',
      ),
    );
    // A character XML does not allow is dropped; NaN and null are empty cells.
    assert.ok(
      sheet.includes(
        '<row r="3"><c r="A3" t="inlineStr"><is><t xml:space="preserve">badchar</t></is></c><c r="C3" t="b"><v>0</v></c></row>',
      ),
    );
    assert.ok(sheet.endsWith('</sheetData></worksheet>'));
  });

  test('[file-t96] refuses a sheet name Excel refuses and more columns than a sheet holds', () => {
    for (const sheetName of ['', 'a/b', 'x'.repeat(32), 'q?']) {
      assert.throws(() => XlsxFormat.create({ sheetName }), DeveloperError);
    }
    assert.throws(() => XlsxFormat.create({ rowsPerChunk: 0 }), DeveloperError);
    async function* none(): AsyncGenerator<readonly ExportCell[]> {
      // No rows.
    }
    assert.throws(
      () => XlsxFormat.create().write(new Array<string>(16_385).fill('c'), none()),
      DeveloperError,
    );
  });
});
