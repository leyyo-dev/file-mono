import { DeveloperError } from '@leyyo/core';
import { zipWriter, type ExportCell, type ExportFormat, type ZipEntry } from '@leyyo/file-download';
import { XlsxRowLimitError } from './errors/xlsx-row-limit.error.ts';

/** The most rows of a sheet, the header included. */
export const XLSX_MAX_ROWS = 1_048_576;
/** The most columns of a sheet (`XFD`). */
export const XLSX_MAX_COLUMNS = 16_384;
/** The longest text of a cell. */
const MAX_TEXT = 32_767;
/** Days from 1899-12-30, the day 0 of Excel's 1900 date system, to 1970-01-01. */
const EPOCH_DAYS = 25_569;
const MS_PER_DAY = 86_400_000;

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** How a workbook is written. */
export interface XlsxFormatOptions {
  /** The name of the sheet, at most 31 characters, none of `\ / ? * [ ] :`; `Sheet1` by default. */
  readonly sheetName?: string;
  /** Rows per chunk of bytes; 100 by default. */
  readonly rowsPerChunk?: number;
}

/**
 * XLSX (Office Open XML, SpreadsheetML) for `@FileExport`: one sheet, the header row bold and
 * frozen, texts inline (no shared string table, so nothing grows with the rows), numbers and
 * booleans as values, dates as date cells in UTC. The parts go into a zip of `@leyyo/file-download`
 * as the rows come, without ZIP64; no dependency.
 * @see ECMA-376 Part 1 (SpreadsheetML), ISO/IEC 29500
 */
export class XlsxFormat implements ExportFormat {
  readonly mediaType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  private readonly _sheetName: string;
  private readonly _rowsPerChunk: number;

  private constructor(options: XlsxFormatOptions) {
    this._sheetName = options.sheetName ?? 'Sheet1';
    this._rowsPerChunk = options.rowsPerChunk ?? 100;
  }

  /**
   * An XLSX format: `XlsxFormat.create({ sheetName: 'Orders' })`.
   * @throws {DeveloperError} `leyyo.file.xlsx.invalid-option` for a sheet name Excel refuses or a
   * `rowsPerChunk` below 1.
   */
  static create(options: XlsxFormatOptions = {}): XlsxFormat {
    const name = options.sheetName;
    const rows = options.rowsPerChunk;
    if (
      (name !== undefined && (name === '' || name.length > 31 || /[\\/?*[\]:]/.test(name))) ||
      (rows !== undefined && (!Number.isSafeInteger(rows) || rows < 1))
    ) {
      throw new DeveloperError(
        'leyyo.file.xlsx.invalid-option',
        'XlsxFormat takes a sheet name of 1 to 31 characters without \\ / ? * [ ] : and rowsPerChunk of 1 or more',
        { sheetName: name, fix: "XlsxFormat.create({ sheetName: 'Orders' })" },
      );
    }
    return new XlsxFormat(options);
  }

  /**
   * The bytes of a workbook of the header texts and the rows, as the rows come.
   * @throws {DeveloperError} `leyyo.file.xlsx.too-many-columns` for more than 16,384 columns.
   * @throws {XlsxRowLimitError} while it streams, past 1,048,576 rows.
   */
  write(
    headers: readonly string[],
    rows: AsyncIterable<readonly ExportCell[]>,
  ): AsyncIterable<Uint8Array> {
    if (headers.length > XLSX_MAX_COLUMNS) {
      throw new DeveloperError(
        'leyyo.file.xlsx.too-many-columns',
        `A sheet holds at most ${String(XLSX_MAX_COLUMNS)} columns, not ${String(headers.length)}`,
        { columns: headers.length, fix: 'Export fewer columns, or as CSV.' },
      );
    }
    return zipWriter.write(this._parts(headers, rows), { zip64: 'never' });
  }

  /**
   * The parts of the package; the sheet last, written as the rows come.
   * @yields {ZipEntry} The fixed parts, then the sheet.
   */
  private *_parts(
    headers: readonly string[],
    rows: AsyncIterable<readonly ExportCell[]>,
  ): Generator<ZipEntry> {
    const fixed: readonly [string, string][] = [
      ['[Content_Types].xml', this._contentTypes()],
      ['_rels/.rels', this._rels()],
      ['xl/workbook.xml', this._workbook()],
      ['xl/_rels/workbook.xml.rels', this._workbookRels()],
      ['xl/styles.xml', this._styles()],
    ];
    for (const [name, xml] of fixed) {
      const content = new TextEncoder().encode(xml);
      yield { name, content, sizeBytes: content.length };
    }
    yield { name: 'xl/worksheets/sheet1.xml', content: this._sheet(headers, rows) };
  }

  /**
   * The sheet: the frozen header row, then a row per item.
   * @yields {Uint8Array} The sheet, some rows at a time.
   */
  private async *_sheet(
    headers: readonly string[],
    rows: AsyncIterable<readonly ExportCell[]>,
  ): AsyncGenerator<Uint8Array> {
    const encoder = new TextEncoder();
    const letters = headers.map((_, index) => this._column(index));
    let text =
      `${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0">` +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '</sheetView></sheetViews><sheetData>' +
      this._row(1, letters, headers, true);
    let number = 1;
    for await (const row of rows) {
      number++;
      if (number > XLSX_MAX_ROWS) {
        throw new XlsxRowLimitError({ limit: XLSX_MAX_ROWS });
      }
      text += this._row(number, letters, row, false);
      if (number % this._rowsPerChunk === 0) {
        yield encoder.encode(text);
        text = '';
      }
    }
    yield encoder.encode(`${text}</sheetData></worksheet>`);
  }

  /** One row; the header's cells use the bold style. */
  private _row(
    number: number,
    letters: readonly string[],
    cells: readonly ExportCell[],
    isHeader: boolean,
  ): string {
    const r = String(number);
    const parts = letters.map((letter, index) => {
      const ref = `${letter}${r}`;
      const value = cells[index];
      if (isHeader) {
        return this._text(ref, String(value ?? ''), ' s="1"');
      }
      if (value === null || value === undefined) {
        return '';
      }
      if (value instanceof Date) {
        const serial = value.getTime() / MS_PER_DAY + EPOCH_DAYS;
        return Number.isFinite(serial) ? `<c r="${ref}" s="2"><v>${String(serial)}</v></c>` : '';
      }
      if (typeof value === 'number') {
        return Number.isFinite(value) ? `<c r="${ref}"><v>${String(value)}</v></c>` : '';
      }
      if (typeof value === 'boolean') {
        return `<c r="${ref}" t="b"><v>${value ? '1' : '0'}</v></c>`;
      }
      return this._text(ref, value, '');
    });
    return `<row r="${r}">${parts.join('')}</row>`;
  }

  /** A text cell, inline, escaped and cut at the length Excel takes. */
  private _text(ref: string, value: string, style: string): string {
    const text = this._escape(this._xmlChars(value).slice(0, MAX_TEXT));
    return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${text}</t></is></c>`;
  }

  /** The text without the characters XML 1.0 does not allow (controls but tab and line breaks). */
  private _xmlChars(value: string): string {
    return Array.from(value)
      .filter((c) => {
        const code = c.codePointAt(0) ?? 0;
        return (
          (code >= 0x20 && code !== 0xfffe && code !== 0xffff) ||
          code === 0x09 ||
          code === 0x0a ||
          code === 0x0d
        );
      })
      .join('');
  }

  /** `A`, `B`, ..., `Z`, `AA`, ... of a column from 0. */
  private _column(index: number): string {
    let rest = index + 1;
    let letters = '';
    while (rest > 0) {
      const digit = (rest - 1) % 26;
      letters = String.fromCharCode(65 + digit) + letters;
      rest = Math.floor((rest - 1) / 26);
    }
    return letters;
  }

  private _escape(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private _contentTypes(): string {
    const ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    return (
      `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/xl/workbook.xml" ContentType="${ct}.sheet.main+xml"/>` +
      `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${ct}.worksheet+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="${ct}.styles+xml"/>` +
      '</Types>'
    );
  }

  private _rels(): string {
    return (
      `${HEAD}<Relationships xmlns="${PKG_REL}">` +
      `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
      '</Relationships>'
    );
  }

  private _workbook(): string {
    return (
      `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>` +
      `<sheet name="${this._escape(this._sheetName)}" sheetId="1" r:id="rId1"/>` +
      '</sheets></workbook>'
    );
  }

  private _workbookRels(): string {
    return (
      `${HEAD}<Relationships xmlns="${PKG_REL}">` +
      `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
      `<Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/>` +
      '</Relationships>'
    );
  }

  /** Style 0 plain, 1 the bold header, 2 a date and time. */
  private _styles(): string {
    return (
      `${HEAD}<styleSheet xmlns="${MAIN}">` +
      '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'
    );
  }
}
