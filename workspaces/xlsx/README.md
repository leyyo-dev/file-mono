<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██                          ░██
   ░██      ░██                          ░██
░████████░██░██ ░███████       ░██    ░██░██ ░███████░██    ░██
   ░██   ░██░██░██    ░██░██████░██  ░██ ░██░██       ░██  ░██
   ░██   ░██░██░█████████        ░█████  ░██ ░███████  ░█████
   ░██   ░██░██░██              ░██  ░██ ░██       ░██░██  ░██
   ░██   ░██░██ ░███████       ░██    ░██░██ ░███████░██    ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 xlsx
🟩 excel
🟩 export
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-xlsx

XLSX exports for `@FileExport` of `@leyyo/file-download`: a SpreadsheetML workbook (ECMA-376)
written row by row into the streamed zip of `zipWriter`, so a list of any length is exported
with the memory of a few rows. No dependency.

```ts
import { FileExport } from '@leyyo/file-download';
import { XlsxFormat } from '@leyyo/file-xlsx';

@Get('/export')
@FileExport<Order>({
  columns: [{ key: 'no', header: 'No' }, { key: 'total', header: 'Total' }],
  format: XlsxFormat.create({ sheetName: 'Orders' }),
})
export(): AsyncIterable<Order> {
  return this.orders.stream({});
}
```

- One sheet; the header row is bold and frozen.
- Texts are inline strings (no shared string table, which would grow with the rows), cut at
  32,767 characters, without the characters XML 1.0 does not allow; numbers and booleans are
  values; dates are date cells (`yyyy-mm-dd hh:mm:ss`, UTC); `null`, `undefined` and a number
  that is not finite are empty cells.
- A sheet holds 1,048,576 rows with the header: past it the stream ends with
  `XlsxRowLimitError`; export such a list as CSV. More than 16,384 columns is the developer error
  `leyyo.file.xlsx.too-many-columns`.
- `XlsxFormat.create({ sheetName, rowsPerChunk })`: a sheet name of 1 to 31 characters without
  `\ / ? * [ ] :`; rows per chunk of bytes, 100 by default.

Why no spreadsheet library: `exceljs`'s streaming writer brings several packages (`archiver`,
`unzipper`, `jszip`, ...) for what a few hundred lines write; `xlsx` (SheetJS) holds the whole
workbook in memory. An export needs one sheet of values, which this package writes; styling,
formulas and several sheets are not its aim.
