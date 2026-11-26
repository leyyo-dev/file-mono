import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { callLanguage, config, DeveloperError, provider, runtimeInfo } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { Get } from '@leyyo/common-http';
import { CsvFormat, FileDownload, FileExport } from '@leyyo/file-download';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

interface Order {
  readonly no: string;
  readonly total: number;
  readonly paidAt: Date;
}

/** The locales the header texts were asked in. */
const asked: string[] = [];
/** How many rows the handler made; the export reads them as it writes. */
const made = { count: 0 };

@Controller({ path: '/orders' })
class ExportController {
  @Get('/export')
  @FileExport<Order>({
    columns: [
      {
        key: 'no',
        header: (locale) => {
          asked.push(locale);
          return locale === 'tr' ? 'Sipariş No' : 'Order No';
        },
      },
      { key: 'total', header: 'Total' },
      { key: 'paidAt', header: 'Paid', value: (o) => o.paidAt },
    ],
  })
  export(): AsyncGenerator<Order> {
    // As a caller middleware sets it, before the rows are read.
    callLanguage.set('tr');
    return this._rows();
  }

  private async *_rows(): AsyncGenerator<Order> {
    for (let index = 1; index <= 250; index++) {
      made.count++;
      yield {
        no: `A-${String(index)}`,
        total: index * 1.5,
        paidAt: new Date(Date.UTC(2026, 10, 27)),
      };
      await Promise.resolve();
    }
  }

  @Get('/named')
  @FileExport({
    columns: [{ key: 'a' }],
    format: CsvFormat.create({ hasBom: false }),
    fileName: 'rapor',
  })
  named(): { a: string }[] {
    return [{ a: 'x' }];
  }

  @Get('/broken')
  @FileExport({ columns: [{ key: 'a' }] })
  broken(): unknown {
    return 42;
  }
}

let base = '';

beforeEach(async () => {
  config.load({ sources: [testTool.source({})] });
  runtimeInfo.use({ name: '@acme/orders-api' });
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
  runtimeInfo.$testReset();
  asked.length = 0;
  made.count = 0;
});

describe('@FileExport over HTTP', () => {
  test("[file-t93] streams the rows as CSV, headers in the caller's language, named by the service and the time", async () => {
    const res = await fetch(`${base}/export`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(
      res.headers.get('content-disposition') ?? '',
      /^attachment; filename=orders-api-\d{8}-\d{6}\.csv$/,
    );
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-length'), null);
    const bytes = Buffer.from(await res.arrayBuffer());
    // The byte order mark, so Excel reads UTF-8.
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const lines = bytes.subarray(3).toString('utf8').split('\r\n');
    assert.deepEqual(asked, ['tr']);
    assert.equal(lines[0], 'Sipariş No,Total,Paid');
    assert.equal(lines[1], 'A-1,1.5,2026-11-27T00:00:00.000Z');
    assert.equal(lines[250], 'A-250,375,2026-11-27T00:00:00.000Z');
    assert.equal(lines.length, 252);
    assert.equal(made.count, 250);
    const named = await fetch(`${base}/named`);
    assert.equal(named.headers.get('content-disposition'), 'attachment; filename=rapor.csv');
    assert.equal(await named.text(), 'a\r\nx\r\n');
  });

  test('[file-t94] refuses wrong options when made and a handler that returns no rows', async () => {
    assert.throws(() => FileExport({ columns: [] }), DeveloperError);
    assert.throws(() => FileDownload({ mode: 'fast' as 'stream' }), DeveloperError);
    assert.throws(() => FileDownload({ disposition: 'open' as 'inline' }), DeveloperError);
    const res = await fetch(`${base}/broken`);
    assert.equal(res.status, 500);
    await res.arrayBuffer();
  });
});
