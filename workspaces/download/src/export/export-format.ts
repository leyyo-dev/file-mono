/** A value of one cell of an export; `null` and `undefined` are empty cells. */
export type ExportCell = string | number | boolean | Date | null | undefined;

/** A column of an export: where its value comes from and its header text. */
export interface ExportColumn<T = Record<string, unknown>> {
  /** The field of the row the value is read from, when `value` is missing. */
  readonly key: string;
  /**
   * The header text: fixed, or in the caller's language (`callLanguage.locale` of the call), e.g.
   * a text of the application's catalog, `i18n` of `@leyyo/common-i18n`:
   * `(locale) => i18n.show('shop.Order', 'total', { language: locale })`.
   * The key itself when missing.
   */
  readonly header?: string | ((locale: string) => string);
  /** The value of the cell; `row[key]` by default. */
  readonly value?: (row: T) => ExportCell;
}

/** A file format of `@FileExport`: CSV here, XLSX in `@leyyo/file-xlsx`. */
export interface ExportFormat {
  /** The media type of the files it writes. */
  readonly mediaType: string;
  /**
   * The bytes of a file of the header texts and the rows, written row by row as the rows come;
   * never the whole file in memory.
   */
  write(
    headers: readonly string[],
    rows: AsyncIterable<readonly ExportCell[]>,
  ): AsyncIterable<Uint8Array>;
}
