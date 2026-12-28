<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██
   ░██      ░██
░████████░██░██ ░███████
   ░██   ░██░██░██    ░██
   ░██   ░██░██░█████████
   ░██   ░██░██░██
   ░██   ░██░██ ░███████

       ░██                                     ░██                          ░██
       ░██                                     ░██                          ░██
 ░████████ ░███████ ░██    ░██    ░██░████████ ░██ ░███████  ░██████  ░████████
░██    ░██░██    ░██░██    ░██    ░██░██    ░██░██░██    ░██      ░██░██    ░██
░██    ░██░██    ░██ ░██  ░████  ░██ ░██    ░██░██░██    ░██ ░███████░██    ░██
░██   ░███░██    ░██  ░██░██ ░██░██  ░██    ░██░██░██    ░██░██   ░██░██   ░███
 ░█████░██ ░███████    ░███   ░███   ░██    ░██░██ ░███████  ░█████░██░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 download
🟩 zip
🟩 csv
🟩 export
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-download

File downloads on routes of `@leyyo/server`, streamed, never whole in memory (file-t84, file-t85):

- `@FileDownload(...)`: the file a handler names, a file of the file hook (`{ id }`, a
  `FileRef`) or a key of a bucket, with ranges, entity tags, a safe name and the right
  `Content-Disposition`; a list of them as one zip.
- `@FileExport(...)`: a list of rows as CSV (`CsvFormat`) or XLSX (`XlsxFormat` of
  `@leyyo/file-xlsx`), written row by row.
- `zipWriter`: a streaming, store-only zip writer with ZIP64, no dependency.

Needs a server of `@leyyo/server` that answers bytes as a stream (a route with its own media type
returning an async iterable).

## One file

```ts
import { Get } from '@leyyo/common-http';
import { FileDownload } from '@leyyo/file-download';

@Controller({ path: '/orders' })
class OrderController {
  // A file of the file hook: { id } or { id, name }.
  @Get('/:orderId/invoice')
  @Input(OrderRef)
  @FileDownload({ fileName: (r: { no: string }) => `invoice-${r.no}` })
  async invoice(input: OrderRef): Promise<{ id: string; no: string }> {
    const order = await this.orders.get(input.orderId);
    return { id: order.invoice.id, no: order.no };
  }

  // A key of a bucket: a string or { key, name }.
  @Get('/:orderId/label')
  @Input(OrderRef)
  @FileDownload({ bucket: 'labels', disposition: 'attachment' })
  label(input: OrderRef): string {
    return `labels/${input.orderId}.pdf`;
  }
}
```

| Option         | Default             | What it does                                                                                     |
| -------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `fileName`     | file-3's rule       | the name, fixed or from the result and the input                                                 |
| `mediaType`    | the stored one      | the media type of the answer                                                                     |
| `disposition`  | `auto`              | `auto` is `inline` only for raster images and PDF (`mediaTypes.isInlineSafe`), else `attachment` |
| `mode`         | `redirect`          | a lookup with a signed HTTP(S) `url` answers 302 to it; `stream` sends it through the service    |
| `hook`         | `main`              | the file hook of `{ id }` results                                                                |
| `bucket`       | `main`              | the bucket of key results (`@leyyo/bucket`, an optional peer)                                    |
| `cacheControl` | `private, no-cache` | `Cache-Control` (`private, no-store` for a zip)                                                  |
| `checkContent` | `false`             | reads the first bytes (`@leyyo/file-probe`) and refuses a file not of its type (409)             |

The answer carries `Content-Type`, `Content-Disposition` (non-ASCII names as `filename*`),
`X-Content-Type-Options: nosniff`, `Cache-Control`, `ETag`, `Content-Length` and
`Accept-Ranges: bytes`.

- `Range: bytes=a-b`, `a-` and `-n` answer 206 with `Content-Range`; a range past the end 416
  (`FileRangeError` of `@leyyo/server`, `Content-Range: bytes */size`); several ranges, another
  unit or a header that does not parse answer the whole file (RFC 9110 allows it).
- `If-None-Match` (weak comparison) answers 304; `If-Range` with another tag or a date answers
  the whole file.
- The `ETag` of a bucket key is the storage's; of a file of the hook, a hash of its id, its
  version (`info`, when the hook has it) or else its size, and its media type.
- HEAD sends the head only; a client that goes away stops the read of the file.

### The file name (file-3)

The first that is given, cleaned: the decorator's `fileName`, the `name` the handler returned,
the `FileLookup`'s `name`, else `{service basic-name}-{yyyyMMdd-HHmmss}.{ext}` in UTC
(`orders-api-20261127-143005.pdf`, `fileNames` of `@leyyo/file`). Cleaning drops path parts,
control and bidirectional characters and leading dots and cuts at 200 characters. The extension
comes from the media type (`mediaTypes.extensionOf`): added when the name has none or an unknown
one, put in place of one of another type (`report.pdf` sent as PNG is `report.png`).

## Several files as a zip

A handler that returns a list answers one zip (`application/zip`, an attachment): every file is
found first (a missing one is 404 before the first byte), then they stream one after the other.
Names follow the rule above per file and are made unique (`a.png`, `a (2).png`), without case.
Entries are stored, not compressed: images, video, PDF and office files are compressed already.

```ts
@Get('/:repairId/photos')
@Input(RepairRef)
@FileDownload({ fileName: (_r, i: RepairRef) => `repair-${i.repairId}-photos` })
async photos(input: RepairRef): Promise<FileRef[]> {
  return (await this.repairs.get(input.repairId)).photos;
}
```

## Exports

```ts
import { i18n } from '@leyyo/common-i18n';
import { CsvFormat, FileExport } from '@leyyo/file-download';
import { XlsxFormat } from '@leyyo/file-xlsx';

@Get('/export')
@FileExport<Order>({
  columns: [
    { key: 'no', header: (locale) => i18n.show('shop.Order', 'no', { language: locale }) },
    { key: 'total', header: 'Total', value: (o) => o.total.amount },
    { key: 'paidAt', header: 'Paid' },
  ],
  format: XlsxFormat.create({ sheetName: 'Orders' }), // CsvFormat.create() by default
  fileName: 'orders',
})
export(): AsyncIterable<Order> {
  return this.orders.stream({ status: 'paid' }); // a cursor, read as the file is written
}
```

- The header texts are read once per call in the caller's language (`callLanguage.locale`, file-t93); set
  it before the rows are read (a caller middleware does).
- Return the rows from a plain method: an `async *` handler's body runs only when the first row
  is read, after the head of the answer was written.
- `CsvFormat.create({ delimiter, hasBom, isFormulaSafe, rowsPerChunk })`: RFC 4180, CRLF, a
  UTF-8 BOM by default (Excel), dates as ISO 8601 in UTC, and `'` before a text that starts with
  `=`, `+`, `-`, `@`, a tab or a carriage return (CSV injection).
- An `ExportFormat` of your own: `{ mediaType, write(headers, rows) }`.

## `zipWriter`

```ts
import { zipWriter } from '@leyyo/file-download';

const bytes = zipWriter.write([
  { name: 'a.pdf', content: stream, sizeBytes: 1024 },
  { name: 'b.txt', content: Buffer.from('b') },
]); // AsyncIterable<Uint8Array>
```

Store only, UTF-8 names, CRC-32 of `node:zlib`, data descriptors; ZIP64 for an entry of unknown
size or over 4 GiB and an archive past 4 GiB or 65,535 entries (`zip64: 'never'` refuses them).
An entry whose content is not of its `sizeBytes` fails the archive (`ZipEntrySizeError`).
An entry name is a relative path of `/`-separated segments (`photos/a.png`); `../x`, `/x`, `C:x`,
`a\\b`, an empty segment or a control character is refused (`leyyo.file.download.zip-name`), so a
client that unpacks the archive never writes outside its folder (zip slip). A name made from user
input goes through `fileNames` of `@leyyo/file` first.
`zipReader` of `@leyyo/file-download/testing` reads an archive back in tests.

## Errors

| Class                          | Status | When                                                           |
| ------------------------------ | ------ | -------------------------------------------------------------- |
| `DownloadNotFoundError`        | 404    | the service has no file of the id, or the bucket no object     |
| `DownloadContentMismatchError` | 409    | `checkContent`: the first bytes are not of the stored type     |
| `ZipEntrySizeError`            | 500    | a zip entry's content is not of its size (the stream is ended) |
| `FileRangeError` (server)      | 416    | a range past the end of the file                               |

Developer errors: `leyyo.file.download.invalid-option`, `.invalid-result`, `.no-content` (a
streamed file of a hook without `content`), `.bucket-missing`, `.probe-missing`, `.zip-name`,
`.export-not-rows`.
