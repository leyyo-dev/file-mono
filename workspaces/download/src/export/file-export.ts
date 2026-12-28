import { callLanguage, defineInterceptor, DeveloperError, type HandlerContext } from '@leyyo/core';
import { fileNames } from '@leyyo/file';
import { HTTP_RESPONSE, httpDownload } from '@leyyo/server';
import { FQN } from '../leyyo/namespace.ts';
import { CsvFormat } from './csv-format.ts';
import type { ExportCell, ExportColumn, ExportFormat } from './export-format.ts';

/** The options of `@FileExport`. */
export interface FileExportOptions<T = Record<string, unknown>> {
  /** The columns, in order: where each value comes from and its header text. */
  readonly columns: readonly ExportColumn<T>[];
  /** The format: `CsvFormat.create()` by default, `XlsxFormat.create()` of `@leyyo/file-xlsx`. */
  readonly format?: ExportFormat;
  /**
   * The file name (file-3's rule): fixed, or made from the input; else
   * `{service}-{yyyyMMdd-HHmmss}.{ext}` in UTC. The format's extension is added.
   */
  readonly fileName?: string | ((input: unknown) => string | undefined);
}

/**
 * The rows of an export, each made into its cells as it is read.
 * @yields {readonly ExportCell[]} The cells of each row.
 */
async function* cellsOf<T>(
  rows: AsyncIterable<T> | Iterable<T>,
  columns: readonly ExportColumn<T>[],
): AsyncGenerator<readonly ExportCell[]> {
  for await (const row of rows) {
    yield columns.map((c) =>
      c.value === undefined
        ? ((row as Record<string, unknown>)[c.key] as ExportCell)
        : c.value(row),
    );
  }
}

/** Whether a value can be read row by row. */
function isRows(value: unknown): value is AsyncIterable<unknown> | Iterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (Symbol.asyncIterator in value || Symbol.iterator in value)
  );
}

const defaultFormat = CsvFormat.create();

const def = defineInterceptor<FileExportOptions<unknown>>({
  fqn: FQN.of('FileExport'),
  contexts: ['http'],
  // The rows are written as the file, never sent as they are, so the route needs no `@Output`.
  tags: ['answers-result'],
});

def.setCallback(async (ctx: HandlerContext, options, call) => {
  const rows = await call();
  if (!isRows(rows)) {
    throw new DeveloperError(
      'leyyo.file.download.export-not-rows',
      `${ctx.host.name}.${ctx.member} is an @FileExport route but returned no rows`,
      {
        target: `${ctx.host.name}.${ctx.member}`,
        hint: 'An export writes the rows as they come: an async iterable (an async * method, a cursor of the repository) or a list.',
        fix: 'async *orders(): AsyncGenerator<Order> { yield* repository.stream(...) }',
      },
    );
  }
  const format = options.format ?? defaultFormat;
  const locale = callLanguage.locale;
  const headers = options.columns.map((c) =>
    typeof c.header === 'function' ? c.header(locale) : (c.header ?? c.key),
  );
  const given =
    typeof options.fileName === 'function' ? options.fileName(ctx.input) : options.fileName;
  httpDownload.attach(ctx, {
    fileName: fileNames.of({ given, mediaType: format.mediaType }),
    contentType: format.mediaType,
  });
  const response = ctx.get(HTTP_RESPONSE);
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  return format.write(headers, cellsOf(rows, options.columns));
});

/**
 * Answers the rows the handler returns as a file, CSV by default or XLSX with `@leyyo/file-xlsx`,
 * written row by row as they come, so a large list never sits in memory. The header texts are in
 * the caller's language; the name follows file-3's rule.
 *
 * ```ts
 * @Get('/export')
 * @FileExport<Order>({
 *   columns: [
 *     { key: 'no', header: (l) => i18n.show('shop.Order', 'no', { language: l }) },
 *     { key: 'total', header: 'Total', value: (o) => o.total.amount },
 *   ],
 *   format: XlsxFormat.create(),
 * })
 * async *export(): AsyncGenerator<Order> { yield* orders.stream({ status: 'paid' }); }
 * ```
 */
export const FileExport = def.factory(<T>(options: FileExportOptions<T>) => {
  if (!Array.isArray(options.columns) || options.columns.length === 0) {
    throw new DeveloperError('leyyo.file.download.invalid-option', '@FileExport needs columns', {
      option: 'columns',
      fix: "@FileExport({ columns: [{ key: 'no', header: 'No' }] })",
    });
  }
  return def.decorate(options as unknown as FileExportOptions<unknown>);
});
