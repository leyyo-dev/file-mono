# Use cases

## Large uploads that survive a cut (2026-11-26)

**Situation.** The workshop of Velo uploads videos of a repair, a few hundred MB each, from a
tablet on a shaky Wi-Fi. A cut at 90% must not start the upload again, the next chunk may reach
another pod, and the file must be checked (an MP4, not too long) before the workshop's record
points to it.

**In NestJS.** There is no built-in. Teams wire `@tus/server` (tus-node-server) by hand into the
Express or Fastify instance under Nest, outside its guards, pipes and filters, and configure its
`FileStore` or `S3Store` themselves; or they take multer, which buffers a whole file per request
and cannot resume. Checking the declared type and size before the bytes, the owner of an upload,
the limits per caller and the cleanup of abandoned uploads are written by hand.

**What Leyyo offers.** `@ChunkedUpload({ chunkSizeBytes, maxSizeBytes, rules })` of
`@leyyo/file-chunked` on a controller method speaks tus 1.0, so the front end uses tus-js-client
or Uppy. The routes run the controller's security; the sessions and chunks live in the database
of `ChunkedRecords.create().configure({ store: 'main' }).attach()` (the chunk store `main` that
`ChunkedUploader.create().target('videos').attach()` names), so any pod
takes the next chunk; the declared rules run at the creation and the content rules
(`fileProber.check`) at the end; the handler gets the finished file once (a key in an
S3-compatible bucket, the bytes, or a temp file) and its answer goes to the client.

**What it brings.** Resumable uploads with the same security, rules, errors and texts as every
other route, no second server inside the service, and nothing in a pod's memory between chunks.

**file-u44** file-t4, file-t5, file-t6, file-t11, file-t12, file-t13, file-t14, file-t15, file-t16, file-t19, file-t20
**file-e45** file-t8, file-t17, file-t120, file-t121, file-t122, file-t123, file-t124, file-t126 — the last chunk sent again after a lost answer is answered again with the completion's status and body (the `FileLookup` too), never stored or handed over twice; while completing it is 423, another chunk 409, and an answer over 64 KiB or of a route with `shouldKeepAnswer: false` is not kept (204 with the offset)
**file-e46** file-t6, file-t21 — after a cut the client asks with HEAD and goes on from the offset, on any pod
**file-d47** file-t255, file-t257 — the chunk routes read bodies within chunkSizeBytes (`@BodyLimit`), so the server's bodyLimitBytes stays small for every other route and never fails a PATCH with 413; a store whose row is smaller than a chunk stops the start (file-t28)
**file-e258** file-t256 — `OPTIONS` of the upload routes tells the tus version, extensions and largest size, as tus 1.0 asks, while CORS preflights stay the server's

## Chunked uploads on the database the company already runs (2026-11-28)

**Situation.** A company runs MySQL (or SQL Server, Oracle, PostgreSQL) and no second database.
Its resumable uploads need the sessions and the chunks in a database every pod shares, and the
operations team will not run another database for them.

**In NestJS.** `@tus/server` stores its uploads in a `FileStore` (a folder every pod would have to
share) or a cloud store (`S3Store`, `GCSStore`, `AzureStore`); a store on a SQL database is written
by hand, with its own tables, placeholders and size limits per database.

**What Leyyo offers.** `ChunkedRecords` of `@leyyo/file-chunked-records` (2026-12-02; the
SQL store `@leyyo/file-chunked-sql` before it) keeps the uploads on the system records of the
record store the service already has: PostgreSQL, MySQL, SQL Server or Oracle through their entity
adapters, in the collections `leyyo_file_uploads`, `leyyo_file_upload_chunks` and
`leyyo_file_upload_parts`. Pods that start together may all create them
(`shouldCreateCollections`), and the largest chunk is what fits one record of the database as
base64 (about 48 MiB on PostgreSQL, 12 MiB on MySQL); a route with larger chunks stops the start.

```ts
MysqlRecordStore.create().database('main').attach();
ChunkedRecords.create().configure({ store: 'main', shouldCreateCollections: true }).attach();
ChunkedUploader.create().attach();
```

**What it brings.**

- Resumable uploads on the database the service already has, with one store for every database
  and no driver of the upload package's own.
- A chunk size the database cannot take, or a record store that is not attached, is found at
  start, not on the first large upload.

**file-u129** file-t158, file-t162

## Resumable uploads on a document database without transactions (2026-11-28)

**Situation.** A company keeps its data in MongoDB (or Couchbase, Firestore, Cosmos DB, DynamoDB)
and runs no SQL database. Its resumable uploads need the sessions and the chunks in a database
every pod shares; two pods may receive the same chunk at once after a retry, and a pod may die
between two writes.

**In NestJS.** `@tus/server` stores its uploads in a `FileStore` (a folder every pod would have to
share) or a cloud store (`S3Store`, `GCSStore`, `AzureStore`); a store on a document database is
written by hand, with its own answer to two writes at one offset, often a multi-document
transaction that not every database or deployment offers.

**What Leyyo offers.** `ChunkedRecords` of `@leyyo/file-chunked-records` (the document
store `@leyyo/file-chunked-document` before it) keeps an upload as a record and each chunk as a
record of its own, its bytes as base64, on every record store. A chunk is written first, then the
upload moves its offset at the revision read; each chunk carries the nonce of the one before it,
so of two writes at one offset only the winner is ever read, the losing pod goes on after it, and
a chunk left by a pod that died between the two writes is skipped and removed with the upload.
The completion is claimed the same way, so of two pods one completes.

```ts
MongoRecordStore.create().store('main').attach();
ChunkedRecords.create().configure({ store: 'main', shouldCreateCollections: true }).attach();
ChunkedUploader.create().attach();
```

**What it brings.**

- Resumable uploads on the document database the service already has, with no transaction.
- A race at one offset ends with one chunk read and the other call told that the offset moved.

**file-u138** file-t159, file-t160
**file-e164** file-t161, file-t163 — every pod judges an upload's expiry, its completion claim and the keep time of a finished upload by the store's clock, not its own; a finished upload past its keep time reads as missing at once and the sweep removes it with the record layer's expiry

## One upload rule, checked before and after the bytes (2026-11-26)

**Situation.** An avatar must be a PNG, JPEG or WebP, at most 5 MB, square and at least 128
pixels wide. The client declares a type and a size before it sends anything; the declaration may
lie (an HTML page named `avatar.png`), so the content has to be checked again once it arrived.

**In NestJS.** `FileTypeValidator` and `MaxFileSizeValidator` of `ParseFilePipe` check a file that
Multer already holds in memory or on disk, the type from the declared MIME type (magic bytes only
in newer versions, through `file-type`); image dimensions, a ban list and checking a declaration
before any byte arrives are written by hand.

**What Leyyo offers.** `@IsFileName`, `@MediaTypeIn` (allow and ban lists with wildcards, ban
wins) and `@ImageDimensions` of `@leyyo/file-upload` check plain values, so the DTO of the start
and the DTO of the content share them; `fileProber.probe(head, sizeBytes)` of
`@leyyo/file-probe` reads the real type from the magic bytes and the image size from the header,
and the same rules check it. Violations carry their own texts (`ImageDimensions#max-width`), on a
field that holds `{ width, height }` and on a class with those fields alike. `@ChunkedUpload` runs
both stages on its own (`rules.declared`, `rules.content`).

**What it brings.** A wrong upload is refused before a byte is sent, and a lying one after; the
rule is written once.

**bucket-u260** bucket-t231, bucket-t232, bucket-t236, bucket-t237, bucket-t241, bucket-t242, bucket-t248, bucket-t251

## A file a record keeps, in a file service of the company's own (2026-11-27)

**Situation.** Velo keeps every file in a file service of its own: it decides where the bytes live,
who may read them and how links are signed. A bike's cover photo is uploaded first, then the bike
is saved with it; a photo uploaded but never saved must go away by itself, and a photo a bike no
longer shows must be let go.

**In NestJS.** Nothing built in: the upload controller calls the file service's SDK by hand, the
service code that saves a bike calls it again to mark the files as used (and forgets the ones it
replaced), and every read that shows a bike asks the service for the links of its files, one by
one or batched by hand.

**What Leyyo offers.** The SDK attaches a file hook (`AcmeFileHook.create().attach()`); the
chunked upload saves the file through it and answers its `FileLookup`, a `newly` file
(`.hook('main')`). A `@FileRelation()` field of the entity keeps its id; the repository claims the
files a write gains and releases the ones it loses, through the outbox, after the write; reads give
the `FileLookup`s in one call per hook. Where files live, their links and their expiry stay the
service's.

**What it brings.** No file code in the services that keep files; a claim is never lost with the
write it belongs to; the front end sends back the lookup it got and reads lookups.

**file-u69** file-t49, file-t50, file-t56, file-t57, file-t58, file-t59, file-t60, file-t61, file-t62, file-t63, file-t64
**file-u70** entity-t620, entity-t621, entity-t622, entity-t623, entity-t624, entity-t625, entity-t626, entity-t627
**file-e72** entity-t622, entity-t625 — one write sends one claim and one release per hook, through the outbox, in the order of the record's writes
**file-e73** file-t52 — an anonymous caller counts by the address of the connection, so a new X-Forwarded-For per request is no new caller
**file-d74** file-t65, file-t66, file-t67, file-t68 — a bucket whose put fails (never connected) answers its error; the last PATCH never hangs

## A file download that resumes, caches and never lies about its type (2026-11-27)

**Situation.** A customer downloads the invoice PDF of an order and the 300 MB repair video of
the workshop. The video must resume after a cut and seek in the player (ranges), the browser
must not download the invoice again when it has it (`ETag`), the file must arrive under a
sensible name (`invoice-42.pdf`, never `download` or `unknown.xlsx`), and a file uploaded as
PNG that is really HTML must never be shown in the browser as a page of the shop.

**In NestJS.** `StreamableFile` streams a `Readable` and sets `Content-Disposition` when it is
given one; ranges, `If-None-Match` and 304, `If-Range`, `Content-Range` and 416 are written by
hand or left to `express.static`, which serves files of a folder, not of a storage or a file
service. The file name, its cleaning (paths, control and bidirectional characters) and the
choice between `inline` and `attachment` are each team's own code.

**What Leyyo offers.** `@FileDownload(...)` of `@leyyo/file-download` on a route method: the
handler returns `{ id }` (a file of the file hook), a bucket key, or `{ id, name }`; the decorator
answers it streamed with `ETag`, `Content-Length`, `Accept-Ranges`, 206 and 416, 304,
`nosniff`, `inline` only for raster images and PDF, and the name of file-3's rule: the
decorator's, the handler's, the lookup's, else `{service}-{yyyyMMdd-HHmmss}.{ext}` in UTC with the
extension of one table (`mediaTypes`). A lookup with a signed link answers 302 so the bytes never
pass through the service; `checkContent` refuses a file whose first bytes are not its type.

**What it brings.** Downloads that resume and cache like static files, from any storage or file
service, with the route's security, and no file shown under a type it is not.

**file-u109** file-t75, file-t76, file-t77, file-t78, file-t79, file-t80, file-t81, file-t82, file-t83, file-t85, file-t87, file-t88
**file-e113** file-t80 — a range with an `If-Range` of an older tag answers the whole file, so a resumed download never mixes two versions
**file-d116** file-t86 — a file stored as PNG whose bytes are HTML is refused (409) with `checkContent`, never sent as an image or a page

## Several files as one zip, streamed (2026-11-27)

**Situation.** The workshop downloads every photo of a repair at once: forty images of 5 MB
each, two of them named `IMG_0001.jpg` by two phones.

**In NestJS.** Teams add `archiver` or `jszip`; `jszip` builds the archive in memory, `archiver`
streams but needs its own wiring to a `StreamableFile`, its own name clashes handling and its
own error handling when a file fails halfway.

**What Leyyo offers.** The handler of `@FileDownload` returns a list of `{ id }` or keys; every
file is found first (a missing one is 404 before the first byte), then the archive streams
entry by entry with `zipWriter` (store only, ZIP64 when needed, no dependency), names made
unique (`IMG_0001 (2).jpg`).

**What it brings.** An archive of any size with the memory of one chunk, and no dependency.

**file-u110** file-t84, file-t89, file-t90
**file-e114** file-t84 — two files of one name get `name (2).ext`, compared without case, so the archive unpacks on every file system

## "Export the orders to Excel" without a buffer (2026-11-27)

**Situation.** The accountant exports a year of orders, 400,000 rows, as CSV for a tool and as
XLSX for Excel, with the column headers in Turkish.

**In NestJS.** `exceljs` (its streaming `WorkbookWriter` is a separate API) or `xlsx` (SheetJS,
whole workbook in memory) for Excel, `csv-stringify` or hand-written CSV for the rest; the
headers' language, the file name, CSV injection (`=HYPERLINK(...)` in a cell) and the BOM that
Excel needs for UTF-8 are each team's own code.

**What Leyyo offers.** `@FileExport({ columns, format })` of `@leyyo/file-download`: the handler
returns an async iterable of rows (a cursor), the columns name their values and their headers in
the caller's language; `CsvFormat` writes RFC 4180 with a BOM and keeps formulas out,
`XlsxFormat` of `@leyyo/file-xlsx` writes SpreadsheetML into the streamed zip, without a
dependency; the name follows file-3's rule.

**What it brings.** Exports of any length with constant memory, safe CSV, and no spreadsheet
library in the service.

**file-u111** file-t91, file-t93, file-t94, file-t95, file-t96
**file-d117** file-t91 — a text that starts with `=`, `+`, `-` or `@` gets a `'`, so a spreadsheet never runs it as a formula

## Uploads straight to the bucket (2026-11-27)

**Situation.** The workshop uploads a 2 GB video; it should go from the tablet to S3 directly,
not through a pod, but the service still decides who may upload what, checks the file and
records it in the file service.

**In NestJS.** The team calls the AWS SDK's `getSignedUrl` in a controller, invents its own
completion endpoint, checks nothing the client declared before signing, and trusts the object at
the end; another caller who learns the key can complete it.

**What Leyyo offers.** `@DirectUpload({ bucket, hook, rules })` of `@leyyo/file-direct` adds
`POST <path>` (the declared rules, then a `put` link of `signUrl` that binds the media type and the size) and
`POST <path>/:uploadId/complete` (the object's size and the rules again, the content rules
through the probe, the move under its key, `save` on the file hook with the bucket location).
Nothing is kept between the two calls: the key carries the caller, so another caller gets 404,
and a repeated completion gets the same file.

**What it brings.** Large uploads that never pass through the service, with the same rules,
owner check and file hook as the chunked uploads.

**file-u112** file-t98, file-t99, file-t100, file-t101, file-t102, file-t103, file-t105
**file-e115** file-t100 — a completion repeated after a lost answer finds the file under its key and gets the same lookup
**file-d118** file-t101 — an object whose content breaks the rules is deleted at the completion, never left in the bucket

## React to an upload's life without hooks in the core (2026-11-28)

**Situation.** A video platform audits every finished upload, counts the bytes of each caller
against a quota and frees the quota of uploads that were never finished. It needs to know when an
upload starts, when it is done and when it expires, and how many of each happen.

**In NestJS.** `@tus/server` emits `POST_CREATE` and `POST_FINISH` on its server object; expired
uploads are removed by calling `cleanUpExpiredUploads()`, which emits no event. The service wires
the events by hand and writes the metrics around them itself.

**What Leyyo offers.** `uploader.on('created' | 'completed' | 'expired', listener)` of
`@leyyo/file-chunked`, in the process, after the state is stored: `completed` says where the file
went (`key`, `bucket`, the `FileLookup` of the file hook), never its bytes; `expired` carries the ids
a sweep removed. The counters `file_chunked_uploads_started_total`, `..._completed_total` and
`..._expired_total` move with every event, by uploader.

**What it brings.**

- Audit, quotas and cleanup hang on the uploader, not on the routes or the core.
- A failing listener is logged and never fails an upload or a sweep.
- The counters come with the package; a dashboard needs no code of the service.

**file-u132** file-t130, file-t131

## Resumable uploads that never copy the file twice (2026-11-28)

**Situation.** A video platform takes 3 GB recordings by tus, chunk by chunk, each chunk on
whichever pod the load balancer picks. Keeping every chunk in the database until the last one and
then writing the whole file to S3 again doubles the bytes moved and keeps gigabytes in the
database per open upload.

**In NestJS.** `@tus/s3-store` of `@tus/server` writes the chunks to S3's multipart upload, but
keeps its own state in the bucket (an `.info` object, and an incomplete part it uploads and reads
back around the chunks), each storage needs another store package with its own behaviour, and the
rules and the probe of the file run nowhere: the service reads the object back to check it.

**What Leyyo offers.** Native parts of `@leyyo/file-chunked`: on a route with `as: 'bucket'` whose
target has multipart uploads (S3 and its vendors, Azure, GCS, a folder, SFTP, the memory bucket)
and a file larger than one part, the creation starts the multipart upload, every full part goes to
`putPart` as soon as its chunks are in and those chunks are dropped, and the completion writes the
last part and puts the parts together. The part size is
`max(minPartBytes, 5 MiB, ceil(length / maxParts))` in whole MiB, one size for every part but the
last. The probe reads the head of the finished object with one ranged `get`. The SQL store keeps
the parts in `chunked_upload_bucket_parts`, the document store in a collection of that name.

**What it brings.**

- The store holds about one part per upload, and the bytes go to the storage once.
- A failed handler keeps the object, and the repeat of the last chunk takes it; a termination, the
  expiry and the sweep abort the multipart upload and delete an assembled object.
- A multipart upload the storage lost, or chunks that are gone, end the upload with 404 instead of
  a broken file.
- Files of one part or less, and targets without multipart uploads, keep the old path, with no
  setting.
- The parts of an upload are read into one buffer, its own, filled again for each part
  (`@leyyo/bucket` 2.0.50 promises that `putPart` keeps no reference to the bytes): on a folder
  bucket about 6.5 % less processor time per chunk and 60–70 MiB less memory for a 192 MiB upload
  (2026-12-24; file-t277, file-t278).
- A chunk that fills a part goes to the bucket without the store in between; the store gets only
  what is left under a part, and the offset moves together with the part. With the uploads on
  PostgreSQL and 8 MiB chunks: 57–71 ms of processor time per chunk where it was 186–195, and
  127–182 ms of time where it was 657–711 (2026-12-24, a loaded machine; file-t284, file-t285).

**file-u148** file-t139, file-t140, file-t141, file-t142, file-t143, file-t144, file-t145, file-t146, file-t284, file-t285, file-t294

## An upload whose bytes skip the database and still survive a crash (2026-12-24)

**Situation.** The pods of a service share their uploads on PostgreSQL and the files end in S3. A
part is in the bucket and the pod dies before it says so; a phone loses its network in the middle
of a chunk; the bucket refuses a part; a user cancels while a part is on its way.

**What Leyyo offers.** The parts of a chunk go straight to the bucket, and one write of the store
moves the offset and keeps the part. Bytes the bucket did not take go to the store.

**What it brings.**

- `HEAD` never counts a byte that is neither in the bucket nor in the store.
- A part written and not recorded is written again under its number; a stale pod gets 409.
- A cut client goes on after the last byte that arrived; a kill costs at most one part.
- An upload cancelled while a part is written leaves no open multipart upload.

**file-u296** file-t286, file-t287, file-t288, file-t289, file-t290, file-t291, file-t292, file-t293, file-t295
