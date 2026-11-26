import { DeveloperError } from '@leyyo/core';
import type { ExportCell, ExportFormat } from './export-format.ts';

/** How a CSV file is written. */
export interface CsvFormatOptions {
  /** Between the cells: `,` by default; `;` for the spreadsheets of many European locales, `\t`. */
  readonly delimiter?: ',' | ';' | '\t' | '|';
  /**
   * Starts the file with the UTF-8 byte order mark, so Excel reads it as UTF-8 and not in the
   * code page of the machine: on by default.
   */
  readonly hasBom?: boolean;
  /**
   * Puts `'` before a text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return, so a
   * spreadsheet never runs it as a formula (CSV injection): on by default. Numbers are not touched.
   * @see https://owasp.org/www-community/attacks/CSV_Injection
   */
  readonly isFormulaSafe?: boolean;
  /** Rows per chunk of bytes; 100 by default. */
  readonly rowsPerChunk?: number;
}

/** A text a spreadsheet could take for a formula. */
const FORMULA = /^[=+\-@\t\r]/;

/**
 * CSV by RFC 4180 (`text/csv; charset=utf-8`): a cell with the delimiter, a quote or a line break
 * is quoted, lines end with CRLF, dates are ISO 8601 in UTC, booleans `true` and `false`.
 * @see RFC 4180
 */
export class CsvFormat implements ExportFormat {
  readonly mediaType = 'text/csv; charset=utf-8';
  private readonly _delimiter: string;
  private readonly _hasBom: boolean;
  private readonly _isFormulaSafe: boolean;
  private readonly _rowsPerChunk: number;

  private constructor(options: CsvFormatOptions) {
    this._delimiter = options.delimiter ?? ',';
    this._hasBom = options.hasBom ?? true;
    this._isFormulaSafe = options.isFormulaSafe ?? true;
    this._rowsPerChunk = options.rowsPerChunk ?? 100;
  }

  /**
   * A CSV format: `CsvFormat.create({ delimiter: ';' })`.
   * @throws {DeveloperError} `leyyo.file.download.invalid-option` for another delimiter or a
   * `rowsPerChunk` below 1.
   */
  static create(options: CsvFormatOptions = {}): CsvFormat {
    const delimiters: readonly string[] = [',', ';', '\t', '|'];
    const rows = options.rowsPerChunk;
    if (
      (options.delimiter !== undefined && !delimiters.includes(options.delimiter)) ||
      (rows !== undefined && (!Number.isSafeInteger(rows) || rows < 1))
    ) {
      throw new DeveloperError(
        'leyyo.file.download.invalid-option',
        'CsvFormat takes a delimiter of , ; tab | and rowsPerChunk of 1 or more',
        { fix: "CsvFormat.create({ delimiter: ';', rowsPerChunk: 100 })" },
      );
    }
    return new CsvFormat(options);
  }

  /**
   * The bytes of a CSV file of the header texts and the rows, as the rows come.
   * @yields {Uint8Array} The lines, some rows at a time.
   */
  async *write(
    headers: readonly string[],
    rows: AsyncIterable<readonly ExportCell[]>,
  ): AsyncGenerator<Uint8Array> {
    const encoder = new TextEncoder();
    let text = (this._hasBom ? '﻿' : '') + this._line(headers);
    let count = 0;
    for await (const row of rows) {
      text += this._line(row);
      if (++count % this._rowsPerChunk === 0) {
        yield encoder.encode(text);
        text = '';
      }
    }
    if (text !== '') {
      yield encoder.encode(text);
    }
  }

  /** One line with its CRLF. */
  private _line(cells: readonly ExportCell[]): string {
    return `${cells.map((c) => this._cell(c)).join(this._delimiter)}\r\n`;
  }

  /** One cell, quoted when it must be. */
  private _cell(value: ExportCell): string {
    if (value === null || value === undefined) {
      return '';
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value !== 'string') {
      return String(value);
    }
    const text = this._isFormulaSafe && FORMULA.test(value) ? `'${value}` : value;
    return text.includes(this._delimiter) || /["\r\n]/.test(text)
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  }
}
