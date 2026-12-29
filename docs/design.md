# Design

## Chunked uploads (2026-11-26)

`@leyyo/file-chunked` takes large files in chunks over HTTP and lets a client resume after a cut,
by the tus protocol 1.0 (https://tus.io/protocols/resumable-upload), so front ends use
tus-js-client or Uppy instead of a client of ours. An application opts in by installing it and
putting `@ChunkedUpload({ chunkSizeBytes })` on a method of a controller.

### Decisions

- **Protocol:** tus 1.0 core (`HEAD`, `PATCH` with `Upload-Offset` and
  `application/offset+octet-stream`, 409 on a wrong offset), with the extensions `creation`,
  `expiration` and `termination`.
- **Routes:** the decorator adds `POST <path>`, `GET`/`HEAD`/`PATCH`/`DELETE <path>/:uploadId` to
  the method, as routes of its controller, so every call runs the controller's security, error
  filters and hub reports; it is an interceptor around the handler, which runs only once, with the
  finished file as its input. Not under `/leyyo/`: the routes are the application's.
- **Setup:** the storages are wired the leyyo way, `ChunkedUploader.create(name?).store(storeName?)
.target(...).options(...).attach()`, each setup method once; the store is attached on its own in
  `chunkStores` (`ChunkedRecords` of `@leyyo/file-chunked-records`, a memory `main` by default,
  refused outside development and test without a reason); a route names its uploader only
  when there are several (`uploader`, `main` by default). The pool `chunkedUploaders` holds them.
  `ChunkedUploadHost` starts them at ready; a setup never attached, a missing uploader, a chunk
  over a limit or `as: 'bucket'` without a target stops the start.
  The memory check runs when the uploader opens; an uploader that never opens (no
  `ChunkedUploadHost`, no `chunkedUploaders.start`) has no start to fail at, so there it is checked
  when the uploader first reaches for its store (`uploader.store`, the one way the upload flow gets
  it; the user, 2026-12-23): refused, the call fails with `leyyo.file.chunked.memory-refused` and
  keeps nothing; allowed, the line `leyyo.file.chunked.memory.exception` is logged then (now with a
  `hint`). Each store is checked and logged once, whichever path comes first; a later use costs
  one flag beside the lookup of the store. Before the config stage the variable cannot be read, so
  the check waits for the open or the next use. An empty option no longer hides the variable
  (before, `memory: { reason: '' }` was refused although `FILE_CHUNKED_MEMORY_REASON` was set). A
  store taken with `chunkStores.get()` and written by hand is not checked there.
- **Chunks in a database, always:** the next chunk of an upload may reach another pod, so the
  sessions and the chunks live in a database every pod shares (`ChunkStore`), never in a pod's
  memory, a temp folder or a cache (`g:cas.1.3:r`). The store of a database is
  `@leyyo/file-chunked-records` on the system record layer (see "The records store" below); the
  memory store is for tests only (`/testing`, `prv.6.11`). `@leyyo/file-chunked-sql` and
  `@leyyo/file-chunked-document` were the first two (2026-11-26 and 2026-11-28); they went on
  2026-12-02.
- **Target optional:** with a target bucket the chunks are streamed in order into its `put` at the
  end, so the storage's own multipart upload runs under it (S3 and every S3-compatible storage,
  and every other driver of `@leyyo/bucket`); the handler gets the key. Without one the route
  takes `as: 'buffer'` (the bytes, with a hard `maxSizeBytes` of at most 256 MiB, refused at the
  creation) or `as: 'path'` (a temp file of mode 0600 with a random name, removed when the call
  ends unless moved). The chunks are deleted from the database after every completion.
- **Chunk size:** `chunkSizeBytes` bounds a `PATCH` body (413) and must fit the store's row
  limit (`maxChunkBytes`). It is the `@BodyLimit` of the routes (file-254, 2026-12-17), which
  replaces the server's `bodyLimitBytes` for them, so the server keeps a small limit for every
  other route; before it, a chunk over the server's limit stopped the start. It is a decorator
  option, read when the class is decorated: a value from config is read before the controller
  class loads. No headroom: the body is the raw chunk. It is not the storage's part
  size, since the chunks are put together before the put, except with native parts (below).
- **Native parts (file-1, 2026-11-28):** for `as: 'bucket'` on a target with `hasMultipart`
  (`@leyyo/bucket` 2.0.37 on) and a file larger than one part, the creation starts the multipart
  upload (its key, upload id and part size kept with the record, `multipart`); the chunks gather
  in the store until a part is full and go to `putPart` (the part kept, the chunks it covers
  dropped: `keepPart`); the completion writes the rest as the last part and calls
  `completeMultipart`; a termination, the expiry and the sweep call `abortMultipart`. So the store
  holds at most about one part of an upload, and the object is never written twice.
  - The part size is one size for every part but the last (R2 needs it): the bucket's
    `minPartBytes`, 5 MiB at least (Azure and GCS take 1 byte, which would be millions of parts),
    larger when `maxParts` parts of it would not hold the file, in whole MiB. A file of one part
    or less, or a size over `maxPartBytes`, takes the old path (the chunks put together at the end).
  - Since 2026-12-24 a chunk that fills a part goes to the bucket without the store (file-236, "The
    parts of a chunk go straight to the bucket"); the next point holds for parts cut from the store.
  - A part is cut after a chunk is appended; a failed `putPart` there is logged and the chunk
    accepted: the next chunk or the completion writes the part again (a number written again
    replaces its part).
  - The record is marked `isAssembled` before `completeMultipart`: from then on the object may
    exist. A failed handler keeps the object (its parts are consumed), and the repeat of the last
    chunk finds the multipart upload gone and takes the object when its size is the upload's.
    Expiry and explicit termination abort the multipart upload by ID. They leave the final key
    alone after an attempted completion because the key may now refer to a different object.
    Cleanup of those objects requires a bucket lifecycle or an ownership-aware reconciliation.
    A multipart upload lost
    before the completion (a lifecycle rule of the storage), or chunks of a part that are gone,
    end the upload with 404.
  - The head of the probe is read back from the object with a ranged `get` after the completion,
    instead of being kept from the first part in the store: one request, and no bytes in the store.
  - New calls of `ChunkStore`: `keepPart`, `parts`, `markAssembled`, and `chunks(id, fromBytes)`;
    the records store keeps the `multipart` field (like `answer`) and the collection
    `leyyo_file_upload_parts`. `finish` and `remove` drop the parts. A store of an older
    `@leyyo/file-chunked` lacks these calls.
- **Rules:** `rules.declared` runs at the creation on `{ name, mediaType, sizeBytes }` from
  `Upload-Metadata` (`filename`, `filetype`) and `Upload-Length`; `rules.content` runs at the end
  through `fileProber.check` of `@leyyo/file-probe`. Two classes, as `@leyyo/file-upload` shows
  them, since a class-level rule (`@ImageDimensions`) cannot run before the bytes. A failed content
  check removes the file and the upload (422).
- **Stored type (20-23):** the object of an upload is stored with the type its content shows,
  `fileProber.storedType(filetype, detected)`: with `as: 'bucket'` the assembler reads the head
  (512 KiB) before it starts the put and puts with that type; native parts must start with the
  declared type (`startMultipart` takes it before any byte) and the completion checks it. A
  declared type the content contradicts is refused in every form (422 `FileTypeMismatchError`,
  the upload and its object removed), not stored under the detected type with the declaration
  recorded: one rule for the assembled and the native path, and for `@DirectUpload`, where the
  type cannot be changed. Before this the object kept the client's `filetype`: an HTML page
  declared as PNG was served as `text/html` by a content rule that said PNG.
- **Repeat and ownership (20-50):** a repeat of the last chunk goes through the same lookup as
  every call (`_find`: route, owner, expiry), before and after the completion; another caller
  gets 404. Checked against the review, the chunked repeat had no hole; a test keeps it so.
- **Owner:** the caller who created an upload is the only one who sees it (`owner`, the `sub`
  claim by default); another gets 404, never 403, so an id is not confirmed. Without a caller the
  random address is the capability and the limit per caller counts by the address of the
  connection (`peer` of the core's `CallRequest`), never by `ip`: a framework with a trust-proxy
  setting takes `ip` from the client's own `X-Forwarded-For`, so a new header per request would be
  a new caller (file-51, 2026-11-27). Without a peer every anonymous caller shares one key.
- **Ids:** 24 random bytes, base64url (192 bits); never in error params or logs.
- **Offsets:** a chunk is appended with the conditional move of the offset (a write at the
  revision read), so of two calls at one offset one wins. A wrong offset is 409.
- **Repeats:** the store keeps where the last chunk started and its CRC-32 (a SHA-256 until
  2026-12-26, below); the same chunk again
  (a lost answer) is answered again without writing it twice, also after the completion, while
  the finished record is kept (`doneKeepMs`, 1 hour). While the upload is being completed the
  repeat is 423; any other chunk after the completion is 409.
- **The kept answer** (file-119, 2026-11-27): `finish` keeps the completion's answer on the
  record (`ChunkedUploadAnswer`: the status, `Upload-Offset`, the handler's body as JSON text; the
  `answer` field of the records store), and a repeat of the last chunk after the
  completion answers exactly that, so a tus client that lost the first answer still gets its
  `FileLookup`. Before, it got 204 with `Upload-Offset` and no body.
  - Size: the body is kept up to `CHUNKED_ANSWER_MAX_BYTES`, 64 KiB of UTF-8 JSON. A lookup or a
    small record fits many times; a larger answer would make every finished row heavy for an hour.
    Above it, or for a body with no JSON form (bytes, a stream), nothing is kept (a warning in the
    log) and the repeat answers 204 with `Upload-Offset`, which is still a correct tus answer.
  - Headers: only the flow's own (`Upload-Offset`); the headers a handler sets itself are never
    kept: the answer control cannot read them back, and a `Set-Cookie` is a secret.
  - Secrets: the body is kept as it is, also when it holds a signed link (a `thumbUrl`). It goes
    back only to who may reach the upload (its owner, or the holder of its 192-bit address), lives
    only as long as the finished record (`doneKeepMs`) and goes with it, and the caller already
    got the same text; refusing it would break the promise of the repeat. A route whose answer is
    a credential that must live in one place only sets `shouldKeepAnswer: false`, and its repeat
    answers 204 with `Upload-Offset`.
  - The body comes back as parsed JSON and runs through the route's answer again; a class instance
    of the first answer is the plain object of its JSON form then.
  - An answer of the handler's own media type (`setContentType`) is kept as its JSON text; the
    repeat answers it as JSON. A chunked upload route answers JSON in practice.
- **Completion:** one call of all the pods claims it for `completionLeaseMs` (another gets 423;
  the claim is a write of the upload's own record at its revision, `claimedUntilMs` by the store's
  clock: see "Not a lock" below);
  the handler's result is the answer of the last `PATCH`. A failed handler removes the file and
  gives the upload back, so the client's retry of the last chunk completes it again.
- **Limits** (`prd.6.1`): `maxSizeBytes` per route (1 GiB by default), `maxActivePerCaller` per
  uploader (10, 429 past it), `Upload-Metadata` at most 64 keys and 8 KiB, the memory store at most
  10,000 uploads.
- **Expiry:** an upload lives `expiresInMs` (24 hours) after its last chunk; expired uploads and
  their chunks are swept at the start and every `sweepIntervalMs` (a light loop of `backgroundWork`
  of `@leyyo/core`, like the sweeps of leyyo/bucket-mono, and a running sweep is deferred work the
  stop of the application waits for; the scheduler is not needed for one query a minute), and an
  expired one met by a call is removed then. Times come from the store's clock
  (`ChunkStore.now`, `uploader.now()`) when the store has one; a `done` upload kept for repeats
  goes by the store's own expiry (`ChunkStore.purge`), which the sweep calls.
- **Errors:** one class per kind, extending the HTTP class of its status, with texts in
  `assets/i18n/en.json`; every answer, errors too, carries `Tus-Resumable`.

### The records store (2026-12-02, todo entity-681)

`@leyyo/file-chunked-records` keeps the uploads on the system record layer of leyyo/entity-mono
(`@leyyo/record`), the way the scheduler and the webhooks moved the same day: one store on
every database the record stores run on, instead of a SQL driver and a document driver of the
repository's own.

- **Mapping.** The namespace `file`; the collections `uploads`, `upload_chunks` and `upload_parts`
  (`leyyo_file_uploads`, `leyyo_file_upload_chunks`, `leyyo_file_upload_parts` with the default
  prefix `RECORD_TABLE_PREFIX`). The tables of the old stores were `chunked_uploads`,
  `chunked_upload_parts` (the chunks) and `chunked_upload_bucket_parts`; the new names say what
  they hold (a chunk is not a part of the bucket).
- **The chain of the document store kept.** A chunk record is written first under a key of its own
  (upload id, start, random nonce, with the nonce of the chunk before it), then the upload's offset
  moves at the revision read; a loser removes its chunk; `chunks` follows the nonces back from the
  upload's `lastNonce`, so a chunk left by a pod that died between the two writes is never read.
  No transaction, so every record store runs it (file-t159).
- **Expiry through the layer, where nothing else is owed.** A `done` upload gets the TTL field
  `keptUntilMs` (its keep time): it reads as missing once past, and `purge()` removes it with
  `expire()` of the layer (file-t161). An abandoned upload (`uploading` or `completing` past its
  expiry) is not given a TTL: the layer would hide it from `find` at once, and its removal owes
  more than a `DELETE` (the multipart upload in the target bucket given up, the `expired` event,
  its chunks in another collection). So the sweep keeps listing it on the index `expiry` and
  removing it with its chunks and parts (file-t14, file-t142, file-t160).
- **The expired pages have one order (todo file-259, 2026-12-23).** `expired` skips the live
  completion claims page by page (`find` with `offset`), and its order was the expiry alone. Rows
  that tie in the `ORDER BY` have no fixed place between two queries: SQL Server says so for
  `OFFSET ... FETCH` (stable pages need an `ORDER BY` that is unique), and on SQL Server 2025 four
  uploads expiring at once came as pages that repeated one and left one out, so an abandoned
  upload was never swept (file-t208 on ly-mssql; the other five servers happened to keep one
  order). For some hours of 2026-12-23 the index `expiry` was `(state, expiresAtMs, id)` and the
  pages were ordered by the expiry, then the id. Since the same day the record layer ends the
  order of every ordered page with the record key (`@leyyo/record` 0.1.15), in the statement and
  in the keys of its indexes, so the store's own term is gone again: the index is `(state,
expiresAtMs)` and the order the expiry alone (record-60, 2026-12-23; decided by proposal, by the
  session that works the todo, not by the user yet). On PostgreSQL 16 the first page reads the
  index in its order, without a sort (`EXPLAIN`, 3000 uploads). A database made in those hours
  keeps its three-field index: `ensure` and `start` never drop or change an index that exists.
  A SQL store that finds an index under the name with another list of fields says so once at
  the start (`@leyyo/record` 0.1.17), as the developer warning `leyyo.record.changed.index`
  (the collection `leyyo_file_uploads`, the index `ix_leyyo_file_uploads_expiry`, the fix), and
  goes on. `expired` answers the same on it; its pages past the first may sort, as the id stands
  between the expiry and the key. No migration is written: nothing is published and the form
  lived for hours. Two commands renew it, the first on the database (its own form of the
  statement: MySQL and SQL Server name the table too), the second in the service:

  ```sh
  DROP INDEX ix_leyyo_file_uploads_expiry;
  leyyo run core.schema --step records.file.main
  ```

  (`records.file.{store}` for another record store than `main`; the names carry the configured
  table prefix.) Seen on ly-postgres with a three-field `expiry` made by hand, 2026-12-23: the
  start warned once, naming `ix_leyyo_file_uploads_expiry`, and `expired` answered; the other
  servers were not tried.

- **The expired pages and the links of the chunks go on after the last record read, never at an
  offset** (record-60, 2026-12-23; decided by proposal, by the session that works the todo, not
  by the user yet). `expired` passes the live completion claims a page at a time. With an offset
  of the whole set, a completion another pod finished meanwhile pulled every later upload forward
  by one, and an abandoned one behind it was left out until the next sweep (file-t265). The pages
  now use `after` of the record layer (`@leyyo/record` 0.1.17, the floor of the range): the place
  of the last upload read (`storeMatcher.position(last, orderBy)`: its expiry, then its id),
  which is the exact keyset "(expiry > x) OR (expiry = x AND key > k)", written by the layer in
  the statement of the SQL stores and read past by its base on the document stores. One query a
  page, no offset, and no limit on the uploads of one millisecond (file-t266: 1002 completions
  of one expiry, one finished between two pages, each read once and the two abandoned ones
  listed). For some hours of 2026-12-23, before the layer had `after`, the next page asked
  `expiresAtMs >= last`, dropped the keys it had seen and grew, with an offset inside one expiry
  past the layer's biggest read (1000), where an upload leaving meanwhile could still hide
  another; that code is gone.
  `_linksOf` (the links of an upload's chunk records, for `chunks`, `keepPart` and the removal
  of the chunks) had offset pages without an order, checked against the layer's `count` and read
  up to three times; a chunk record removed between two pages and the one the offset then
  stepped over cancelled out in that count, and the chain read as broken. Every upload is now
  read in the order of the index `upload` `(uploadId, startBytes)`, with `select` of the link
  paths, a page after the last link (`after`: its start, then its key), where a chunk record
  removed meanwhile moves no other out of the pages (file-t267). The count and the retries are
  gone.
  On ly-mysql (MySQL 8.4, 2026-12-23) the first try of that failed: the ordered read of an
  upload of 40 chunks of a mebibyte, and file-t140 and file-t141 of the suite, ended with `Out
of sort memory` (1038); where MySQL sorts instead of reading the index, it sorts the whole
  rows, their bytes included. For some hours an upload of fewer than 1000 chunk records was
  therefore one read without an order and only a larger one was read in ordered pages; that
  hybrid is gone (same day, by the session that works the todo, not by the user yet). The record
  layer now answers it (`@leyyo/record` 0.1.18, the floor of the range; `@leyyo/record-mysql`
  0.1.9, `@leyyo/record-sql` 0.1.10): a find that fails with 1038 is sent again as one statement
  of two steps, the keys and the order keys of the matching records first, then the rows of the
  page. file-t268 reads 40 chunks of a mebibyte so (memory, ly-postgres, ly-mysql). The cost
  stays: on a new MySQL table without statistics each page pays one failed try plus a read of
  the keys of the matching rows; with statistics the page is read from the index, without a
  sort.
- **One clock.** `ChunkStore.now()` (optional, `@leyyo/file-chunked` 0.2.7) gives the store's
  clock; `uploader.now()` reads it for every expiry, completion claim, keep time and sweep
  (file-t163). Before, each pod used its own clock.
- **On the layer only (todo entity-711, 2026-12-02).** `countActive` is the layer's `count` and
  `chunks` reads the links without the bytes with its `find` and `select` on the index `upload`; a
  chunk read so is removed without its revision (`remove(key)`). The pages carried no order then
  and the links were sorted in the process: MySQL sorts the whole rows of an `ORDER BY` and runs
  out of sort memory on chunks of a mebibyte (seen again on ly-mysql with ordered pages,
  2026-12-02); since 2026-12-23 every upload is read in ordered pages, and the record layer
  reads a page MySQL cannot sort in two steps (above). The two races of the database are the layer's too: `ensure()` of two
  pods at once (PostgreSQL's catalog) runs again (file-t162), and an `insertIfAbsent` stopped by a
  MySQL deadlock reads again. The store reads the record store's collection nowhere.
- **Chunk size.** A chunk is one record as base64: `maxChunkBytes` fits the largest record of the
  record store's database (64 MiB PostgreSQL, SQL Server and Oracle; 16 MiB MySQL, MongoDB and
  memory; 20 MB Couchbase; 2 MiB Cosmos DB; 1 MiB Firestore; 400 KiB DynamoDB), less 4 KiB, times
  3/4. SQLite, TiDB, CockroachDB, YugabyteDB and MariaDB, which the SQL store ran on, have no
  record store yet; they come back when entity-mono adds an adapter.
- **Not a lock (todo lock-2).** The completion claim (`claimedUntilMs`) is a lease, but it is a
  write of the upload's own record at its revision: the state `completing` and the claim must
  change together, so an append and a termination see them at once. A lock of `@leyyo/lock` would
  be a second record beside it, written apart, and a second store to attach. It stays a write of
  the record; the store's clock judges it.
- **Data of the old stores.** Not carried over and never dropped by the package. An upload lives
  `expiresInMs` (24 hours by default): a service that moves lets the open ones run out (a client
  starts again on its next 404), and DevOps drops `chunked_uploads`, `chunked_upload_parts` and
  `chunked_upload_bucket_parts` by hand after `expiresInMs` and `doneKeepMs`. A one-time
  migration was weighed and left out: it would copy the bytes of uploads that are abandoned in
  most cases, into a store whose chain needs a nonce per chunk the old SQL rows never had.

### Where Leyyo departs from tus

- `OPTIONS` of the creation and of an upload is a route of its own (`@Options`, file-254,
  2026-12-17): 204 with `Tus-Version`, `Tus-Extension`, `Tus-Max-Size`, `Tus-Resumable` and the
  `Allow` the server's own answer gave; it runs the security of the method like every route. A CORS
  preflight is still answered by the server before any route. The creation's answer keeps the
  same headers, for clients that never send `OPTIONS`.
- `GET <path>/:uploadId` answers like `HEAD` (the router serves `HEAD` with the `GET` route).
- No `Upload-Defer-Length` (400): the declared rules check the size before a byte is sent.
- No `creation-with-upload`, `checksum`, `concatenation` and no `X-HTTP-Method-Override`.
- The last `PATCH` answers what the handler returns (200 with a body), not always 204;
  tus-js-client takes any 2xx and gives it as `lastResponse`.
- A repeated last chunk is answered again (the completion's kept answer, else 204) instead of 409.
- A chunk larger than `chunkSizeBytes` is refused (413) instead of stored in part; tus-js-client
  must be given a `chunkSize`.

### A cut chunk keeps what arrived (file-228, 2026-12-10)

A `PATCH` whose body is cut (the client went, the server cut a stalled request) used to fail in
the HTTP server's body reader, so the route never ran and the whole chunk was sent again. Like
tus's own servers ("store as much of the received data as possible"), the bytes that arrived now
count: `readBody` of `@leyyo/server` hands a cut `application/offset+octet-stream` body to its route
with the bytes received before the cut (server-t553, server-t554), and the flow appends them as it
appends any chunk. Nothing in the flow tells a cut chunk from a short one, and it needs not:

- The boundary is the last byte the server received; a socket gives whole bytes, in order, so
  nothing past it is guessed. `append` is the same atomic step at `Upload-Offset` as for a whole
  chunk, so a cut chunk racing another call, a claimed (`completing`) or a settled upload writes
  nothing, and no completion claim or lease is touched; a cut chunk never reaches the declared
  length (it is shorter than its `Content-Length`), so it never starts a completion.
- `HEAD` reports the moved offset; the client resumes from there. Its last-chunk digest is that
  of the bytes kept, so a resend of the whole chunk at the old offset is a 409, as tus asks
  (the client reads `HEAD` and sends the rest).
- Every store keeps any number of bytes: what is under a part stays in the chunk store until the
  native parts (`directParts`, `partCutter`) make whole parts of `partBytes` from them, so the bucket's minimum part size
  never meets a cut chunk; the completion's length checks (`ChunkedUploadCorruptError`) see one
  more, shorter chunk.
- It needs a `@leyyo/server` with the change (the release after 2.0.78); an older one drops the
  cut chunk whole, as before. Function platforms get a body whole and never see a cut.

### The processor time of a chunk (file-236, 2026-12-23)

The large-upload comparison measured 61–62 ms of processor time per 8 MiB chunk against 14 ms of
tus's own server, and a small request that waits 7–8 ms while an upload runs against 1–2 ms. The
bench `workspaces/chunked-files/bench/upload.bench.ts` reproduces it inside the repository: a tus
upload of 24 chunks of 8 MiB through `@leyyo/server` over `node:http` on the loopback into
`ChunkedFiles` and a `BucketFs` bucket (native parts of 5 MiB), the built packages in a process of
their own, `process.cpuUsage()` of that process, a small `GET` every 20 ms on a second connection.
Measured on an Apple M3 Max (16 cores, 64 GB, macOS 15.2), Node.js 26.12.1, `@leyyo/core` 2.0.276,
`@leyyo/server` 2.0.141, `@leyyo/server-node` 2.0.41, `@leyyo/bucket-fs` 2.0.32, 2026-12-23, while
other work ran on the machine (load average 9–14; under a load of 12–46 every number is about
15 % higher, the ratios the same); medians of 7 uploads, three runs each, before and after back
to back.

| Per 8 MiB chunk                  | Before       | After         |
| -------------------------------- | ------------ | ------------- |
| processor time of the server     | 61–63 ms     | 52–56 ms      |
| of it: system / the main thread  | 15.5 / 27 ms | 13–14 / 25 ms |
| time                             | 32–33 ms     | 30–33 ms      |
| longest wait of a small request  | 6.5–7.1 ms   | 6.9–7.3 ms    |
| longest delay of the event loop  | 8.0–9.1 ms   | 7.9–8.7 ms    |
| the same upload without a bucket | 25.9 ms      | 22.3 ms       |

Where the 62 ms went (a CPU profile of the main thread, a sample of every thread, `--trace-gc`,
and each step measured alone):

- **The completion in the bucket, about 16 ms (26 %).** `completeMultipart` of `@leyyo/bucket-fs`
  copies every part into the object: 380–410 ms for 192 MiB, read and written in pieces of 64 KiB
  through four stream layers.
- **The collector, about 15 ms (a quarter; estimated from the thread sample).** Every buffer of
  bytes counts against V8's limit, and a full collection marks the whole heap on four threads:
  120–145 of them in 76 chunks. A chunk made 32 MiB of buffers: 8 of the socket, 8 read back from
  the store in pieces of a megabyte, 8 of parts, 8 read again at the completion.
- **The MD5 of the parts, 10.8 ms (17 %).** `putPart` of `@leyyo/bucket-fs` hashes a part in one
  call on the event loop: 6.7 ms for 5 MiB. This is the wait of the small request; nothing else
  holds the loop longer than 2 ms (without a bucket the longest wait is 0.9–1.1 ms).
- **The body to the store, 14 ms**: reading the socket about 6.5 ms, 128 writes of 64 KiB 3.5 ms,
  the SHA-256 of the repeat check 3.1 ms (streamed, once, in the same pass; hardware SHA), the
  record about 1 ms (a `PATCH` of 1 KiB costs 0.9–1.2 ms in all).
- **Reading a part back and writing it, about 7 ms**: 2.6 ms to read 8 MiB in pieces of a
  megabyte, 1.5 ms to copy them into the part, the rest the part file.

Nothing in the flow collects a body, hashes it twice or writes synchronously: the body is
streamed to the store and hashed once in the same pass, no write is synced to the disk, and the
server's reader adds no copy (its share of the profile is under 1 %).

What changed here:

- **A part is read straight into its buffer** (`ChunkStore.read`, optional; the folder store has
  it). The part cutter filled a part from `chunks`: a new buffer per megabyte and a copy of each.
  Now the store reads the range into the one buffer that goes to `putPart`: 8 MiB of buffers per
  chunk fewer, 95 full collections instead of 120. Alone: about 56 against 62 ms (−10 to −12 %).
- **A write per batch** (`appendStream` of the folder store). A piece of the socket was a write of
  its own, each a round trip to the thread pool. Now the pieces that arrive while a write runs go
  out together (`writev`), the source waiting once a megabyte waits; no piece waits for a batch to
  fill, so a kill keeps what it kept before (file-t242). On the upload without a bucket: 22.3
  against 25.9 ms (−14 %); with the bucket −6 %.
- Tried and not kept: a fixed batch of a megabyte before a write gained the same 6 % but lost up
  to a megabyte of arrived bytes at a kill (file-234 promises them). One part buffer reused for
  every part gained 6.5 % (and 50 MiB of RSS) but needed `putPart` to promise that it keeps no
  reference to the bytes, which `@leyyo/bucket` did not say then; it does since 2.0.50, and the
  buffer is reused (below, 2026-12-24).
- The SHA-256 stayed then: the repeat check is the design's ("Repeats"), and it cost 3 ms.
- **The digest of a chunk is a CRC-32 since 2026-12-26** (nvl-1056; decided by proposal, by the
  session that works the nvl items, not by the user yet). In a profile of 25 chunks of 8 MiB into
  a folder bucket, the SHA-256 was half of the processor time of the upload (84 of 161 ms); a
  CRC-32 (`zlib.crc32`) costs 0.27 ms for 8 MiB against 3 ms (Node.js 24, Apple M3 Max). The
  digest tells the repeat of the last chunk apart from other bytes at the same start and length:
  only the owner of the upload sends its chunks, so it guards against a client's mistake, never
  an attacker, and a CRC-32 misses such a mistake once in 2^32. A record kept with a SHA-256 before
  the update answers a repeat of its last chunk 409 once. The digest is `ChunkDigest`
  (`createChunkDigest()`), which the stores take in place of a `Hash` of `node:crypto`.
- Tried and not kept (2026-12-26): parts the size of the route's `chunkSizeBytes` (a multiple of
  it), so a chunk of that size fills whole parts and the store keeps nothing between chunks: 13
  against 11 ms a chunk for 8 MiB chunks. `chunkSizeBytes` is the most a chunk may be, not the size
  a client sends (tus clients pick their own): a client of 8 MiB on a route of 16 MiB would put
  every byte through the store.

What is left is not in this repository (measured here on a patched copy of `@leyyo/bucket-fs`,
restored after): the part's hash off the event loop (SHA-256 by `crypto.subtle.digest`, on the
thread pool) takes the wait of the small request from 7.0 to 1.2 ms, the processor time from 50 to
44 ms and the time of a chunk from 29.5 to 22 ms; reading the parts at the completion in pieces of
a megabyte takes the completion from 380 to 225 ms for 192 MiB (50 to 45 ms per chunk); both
together 40 ms per chunk and 20.6 ms of time. After them the collector and the second write of
every byte (a part file, then the object) are the distance to tus, which appends to one file.

#### On `@leyyo/bucket` 2.0.50, and one part buffer per upload (2026-12-24)

Both cuts above were published in `@leyyo/bucket` 2.0.50 and `@leyyo/bucket-fs` 2.0.34 (the part's
hash off the event loop; a completion copies its parts with one reused buffer of a megabyte), and
`putPart` now promises that no driver reads `bytes` after the call settles (its JSDoc,
bucket-t339). With that promise the part cutter keeps **one part buffer per upload**
(`partCutter._buffers`): a part is read into it, handed to `putPart`, and the next part of the
same upload fills it again; the last, shorter part is a view of it.

- The buffer is in its slot only while no part uses it: a cut takes it out and puts it back after
  a part write that succeeded (or a read whose part another cutter had kept meanwhile). So it is
  never the buffer of two parts in flight, and never of two uploads.
- **A failed or stalled part drops its buffer** (decided by proposal, 2026-12-24). The promise of
  `putPart` holds once the call _settles_. A write left behind at the stall deadline has not
  settled (`putPart` takes no signal here, see `cut`), and a driver whose own timeout or abort
  rejects the call may, at that edge, still have a request body on its way. So only a write that
  resolved gives the buffer back; after a rejection, a stall or a failed or left-behind read
  (which could still write into it) the buffer is left to whoever still holds it and the next part
  allocates a new one (file-t278). The cost is one allocation per failed part.
- It is given up when the upload ends: after the last part, when the upload is discarded
  (terminated, expired, a refused completion), and after 5 seconds without a part
  (`PART_BUFFER_IDLE_MS`, decided by proposal, 2026-12-24), so an upload whose client went holds
  no part of memory until it expires. Between two chunks of a running upload the buffer stays:
  an upload in flight holds `partBytes` (5 MiB for files up to 48.8 GiB) all the time, where it
  held them only during a part write before. A last part with no buffer kept gets one of its own
  size, as before (file-t277).
- `@leyyo/file-chunked` needs `@leyyo/bucket` 2.0.50 for it (its peer range says so): with an
  older bucket a driver could keep the bytes it was given.

Measured with the same bench on the same machine, Node.js 26.12.1, `@leyyo/core` 2.0.276,
`@leyyo/server` 2.0.141, `@leyyo/bucket` 2.0.50, `@leyyo/bucket-fs` 2.0.34, 2026-12-24, three
runs each, before and after interleaved (one build, `part-cutter.js` swapped), while other agents
worked on the machine: the load average was 7–9 in the first pair, 9–16 in the second and 16–30
in the third, so the third pair is the weakest. Medians of 7 uploads for the processor time and
the RSS, means for the others.

| Per 8 MiB chunk                           | 2026-12-23, old bucket | New bucket     | New bucket, one part buffer |
| ----------------------------------------- | ---------------------- | -------------- | --------------------------- |
| processor time of the server              | 52–56 ms               | 37.7–47.1 ms   | 35.3–38.8 ms                |
| of it: system                             | 13–14 ms               | 11.3–15.5 ms   | 11.3–13.5 ms                |
| of it: the main thread                    | 25 ms                  | 12.7–17.4 ms   | 12.1–14.2 ms                |
| time                                      | 30–33 ms               | 21.2–37.5 ms   | 20.8–26.0 ms                |
| longest wait of a small request           | 6.9–7.3 ms             | 1.8–4.7 ms     | 2.1–2.6 ms                  |
| longest delay of the event loop           | 7.9–8.7 ms             | 3.2–6.5 ms     | 3.5–3.9 ms                  |
| RSS of the server after the uploads       | not kept               | 345–383 MiB    | 283–310 MiB                 |
| load average of the machine in these runs | 9–14                   | 7.1, 9.3, 16.2 | 8.4, 15.5, 17.6             |

- The new bucket alone: 38 ms of processor time per chunk at a load of 7–13 (38.3 in a first run
  at 13.5, then 37.7 and 41.2; 47.1 at a load of 16), against 52–56 the day before, and the small
  request waits 1.8–2.1 ms on average (0.9–1.3 ms in the best upload of a run, 4–5 ms in the
  worst) where it waited 7. That is what the patched copy had shown (40 ms, 1.2 ms).
- The reused buffer: 37.7 → 35.3 and 41.2 → 38.5 ms in the two pairs at a comparable load
  (−6.4 %, −6.6 %; the third pair, 47.1 → 38.8, moved with the load), and 62–73 MiB less RSS
  (−18 to −20 %). The wait of the small request does not change within what the runs can tell.
- The same upload without a bucket is the path this change does not touch: 21.7–29.7 ms, moving
  with the load only.

What is left is structural, and not a cut of a line:

- **Every byte is written twice more than tus writes it**: into the chunk file of the store, into
  the part file of the bucket, and at the completion from the part into the object. tus's own
  server appends to one file. Native parts exist so that a store shared by pods (a database)
  holds one part at most; a folder store on the same disk as a folder bucket pays for a shape it
  does not need. Closing it means a path where the chunk goes to the bucket without the store in
  between, which is another design, not a cut of this one.
- **The collector**: the buffers of the socket's pieces still live for milliseconds each, and V8
  answers external memory with full collections. The part buffer no longer adds to them; how many
  collections are left was not counted on the new bucket (`--trace-gc` was not run today).
- Against tus's own server (14–16 ms per chunk in the comparison) nothing was measured today; the
  comparison lives in leyyo/vs-nest-mono.

#### The parts of a chunk go straight to the bucket (2026-12-24)

Decided by proposal, by the session that works the todo, not by the user yet: with native parts a
chunk that fills a part no longer passes the chunk store (`directParts`, `chunkSource`). It is the
only path, with no option. The bytes gather in the one part buffer of the upload, behind the bytes
under a part the store holds (read back first); a full part goes to `putPart`; what is left under a
part goes to the store, so any pod goes on with it. The last part of the file goes straight too.
A chunk that fills no part and does not end the file, one without a `Content-Length`, and one that
finds a whole part waiting in the store (a part write failed before) take the store as before.

- **One write moves the offset and keeps the part** (`ChunkStore.appendPart`, required): after
  `putPart` settled, at the offset read. The folder store has both in `upload.json`; the records
  store keeps the last part in a field of the upload (`lastPart`) and gives it its record of
  `upload_parts` before the next one takes its place, since two records have no common
  transaction there. So the offset counts no byte that is neither in the bucket nor in the store.
- **A process that dies after `putPart`**: the offset did not move; the client sends the bytes
  again and the part number is written again (file-t286).
- **A stale writer**: the offset is read again right before `putPart`, and `appendPart` refuses a
  moved one; the chunk is 409 (or a repeat) and the winner's part stays (file-t289, file-t284). What
  is left: two pods in `putPart` of one number at the same moment. The same bytes give the same
  tag; where the storage makes tags at random (S3 with SSE-KMS) the later write makes the
  completion fail, never a wrong object. The cut from the store had that window between two cuts.
- **A repeat**: every write remembers the start of the client's chunk and the digest of its bytes
  so far (`chunkStartBytes`, `chunk.hash`), so a repeat of the whole chunk is known (file-t290).
- **A cut client** keeps what arrived: full parts in the bucket, the rest in the store (file-t288).
- **A part write that fails or hangs**: its bytes and the rest of the chunk go to the store and the
  chunk is accepted (file-t287). A write is left behind after 30 seconds per started 64 MiB (at most
  `completionLeaseMs`), since `HEAD` and the next chunk wait for it; the late write is waited for
  before the number is written again (file-t292).
- **Removed, expired or swept while a part is written**: the store refuses the part, the chunk is
  404 and the multipart upload is aborted a second time, after the part landed (file-t291). A slow
  first part does not move the expiry until it is kept; the folder store moved it before the
  first byte.
- **The type and the content rules** read the finished object, as before (file-t295).
- **`Upload-Checksum`**: the tus `checksum` extension is not offered (see "Where Leyyo departs from
  tus"), so no chunk is refused after its parts were kept. Offering it needs the parts of a chunk
  held back from the offset until the checksum is known: written to the bucket, recorded at the end.
- **What a kill loses.** file-234 promises that a kill keeps the bytes that arrived. Bytes in the
  part buffer are lost with the process: at most one part, sent again by the client. On a store
  with `appendStream` they gather for one second at most; a slower client goes to the store, which
  writes them as they arrive, so it also holds no part of memory (file-t293). A store without it (the
  records) lost the whole chunk before and now keeps its full parts.
  Since 2026-12-29 (file-348) the bytes go to the store also when the client stops for 100 ms in the
  middle of a part; see "What a kill may lose" below.
- **Turns of the event loop**: a socket with the bytes ready hands over up to 2 MiB in one turn,
  copied and hashed in it, and a small request waited 2.5–4.2 ms; `ChunkSource.fill` lets other
  work run after each 512 KiB.

Measured with the same bench (24 chunks of 8 MiB, medians of 7 uploads, the time and the wait
means of 7), sides in turn, 7 pairs, on a machine other agents used (load 14–36). Medians of the 7
runs:

| Per 8 MiB chunk, folder store and folder bucket | Before (range)      | Now (range)         |
| ----------------------------------------------- | ------------------- | ------------------- |
| processor time of the server                    | 31.8 ms (29.5–34.2) | 28.7 ms (27.0–32.7) |
| time                                            | 19.8 ms (17.9–25.4) | 17.7 ms (16.5–35.9) |
| longest wait of a small request                 | 1.4 ms (0.9–5.7)    | 1.7 ms (1.1–7.9)    |
| RSS of the server after the uploads             | 319 MiB (286–349)   | 332 MiB (313–347)   |

About 10 % less processor time and time; the wait and the RSS are slightly higher, within what the
runs can tell. On the records store on PostgreSQL 16 (ly-postgres, folder bucket, 12 chunks, 5
uploads a run, 3 pairs, load 11–24; the processor time of the service, not of the database):

| Per 8 MiB chunk, records store on PostgreSQL | Before      | Now         |
| -------------------------------------------- | ----------- | ----------- |
| processor time of the server                 | 186–195 ms  | 57–71 ms    |
| time                                         | 657–711 ms  | 127–182 ms  |
| longest wait of a small request              | 6.5–8.4 ms  | 2.9–3.9 ms  |
| RSS                                          | 619–653 MiB | 399–456 MiB |

Both tables were measured on a build made before the last change of `chunkSource` (what is left of
a chunk is read and dropped after a failure, so its connection is free again); that change is not
on the path of a chunk that succeeds, and the bench was not run again on it.

The object of a folder bucket is still written a second time at the completion. Writing the parts at
their place in one file would save it, but the driver does not know the part size, and a part
written again would change the bytes under a tag that is already kept; today each write is a file
named by its tag. Not a small change of `@leyyo/bucket-fs`; not done.

#### What a kill may lose (file-348, 2026-12-29)

The rule: **an offset is told only once its bytes are kept.** The offset of an upload moves in three
calls only, `append`, `appendStream` and `appendPart`, each after the bytes are in the store or in the
bucket; `PATCH` answers after them and `HEAD` reads the store (and waits for a chunk this process
still writes). So a kill never takes back a byte the client was told about; it costs a client bytes
sent twice, never a wrong file. "Kept" is what the operating system took: nothing is synced to the
disk, so a power loss of the host is not covered.

What a kill still cost needlessly was a client that had stopped: its bytes waited in memory until
the second of the gathering was over. `GatherLimit` now ends the gathering

- 100 ms after the last piece (`IDLE_MS`, decided by proposal), so what a client sent before it
  stopped is in the store while its chunk is still open (file-t349, file-t350);
- after a second in all (`GATHER_MS`), as before.

Before the first piece of a part only the second counts, since nothing can be lost yet. A timer that
ran out behind a busy event loop lets the sockets be read first, so a loaded server does not take a
fast client for one that stopped (file-t351). A client that keeps sending never reaches either limit
and takes the same path as before: no byte more is written, and the profile below shows no time in
`GatherLimit`. The rest of a chunk whose client stopped passes the store, which costs that chunk its
second write.

What is left, on purpose: a client that is still sending when the process is killed sends at most one
part again (or what it sent in a second, when that is less). Keeping those bytes too means writing
each one to the folder as it comes and again as a part, the write that file-236 removed. Only a
bucket that takes a part piece by piece into the part file itself could avoid both; `putPart` takes
whole parts because S3 does.

**The processor time of a chunk**, read again with `--cpu-prof` on the server of the bench (folder
store, folder bucket, chunks of 8 MiB, `@leyyo/bucket-fs` 2.0.38, Node.js 24; shares of the main
thread's busy time, the start of the process included, no measure of speed): the collector 22 %, the
native code of Node.js without a name 9 %, the start of the part's digest 7 % (`crypto.subtle.digest`
copies the part before it hashes it on the thread pool), the CRC-32 of the repeat check 3.5 %. The
code of the two chunked packages is about 9 % together, spread over many functions, `ChunkSource.fill`
the largest with 2.5 %. There is no line left to cut here: what remains over tus is the shape (the
part's digest, the second file under a part, the security of the route on every chunk). The copy
before the digest belongs to `@leyyo/bucket-fs`.

### Extension points (`prd.2.3`)

- `ChunkStore`: a store of another database implements it and runs `chunkedUploadSuite` and
  `chunkStoreSuite`; `now` and `purge` are optional.
- `keyOf`, `owner` and `probe` (a scanner, ffprobe) per route; `.options(...)` per uploader.
- `uploader.on('created' | 'completed' | 'expired', listener)`: local events of an upload's life
  (see "Events of an upload's life" below).
- `.hook(...)`: the finished file goes to the file service through a file hook (see "The file
  hook" below); `ruleId` per route passes a rule of the service on.

### Events of an upload's life (file-1, 2026-11-28)

- **Local, not on the hub:** `uploader.on(event, listener)` keeps the listeners in the process
  (by uploader, in a `WeakMap`), and returns the remover. Each pod sends the events of the calls
  and the sweeps it ran itself, so every event is sent once, by the pod that did the work; a
  listener that must reach other pods publishes what it needs itself. No hub topic and no core
  hook: the uploads are the package's own state, and a listener needs nothing but its data.
- **After the state is stored:** `created` after the creation is stored, `completed` after the
  upload is stored as `done` (before the last `PATCH` answers), `expired` after the removal. A
  listener never sees an upload the store does not have yet.
- **Awaited, never failing:** the listeners of an event run together and are awaited; one that
  throws is logged (`a listener of a chunked upload event failed`) and fails neither the upload
  nor the sweep, nor the other listeners. A slow `completed` listener delays the answer of the
  last chunk: slow work (a transcode, a mail) is handed off, not done in the listener.
- **The data:** `created` `{ uploader, id, route, owner?, lengthBytes, metadata }`; `completed`
  `{ uploader, id, route, owner?, form, name?, mediaType, sizeBytes, metadata, key?, bucket?,
lookup? }`, where the file went but never its bytes (`bytes`, `path` die with the handler's
  call); `expired` `{ uploader, ids }`, once per sweep with the ids it removed (none sent when it
  removed none), or with the one id when a call finds its upload expired.
- **Counters:** every event moves a counter of `metricFactory` of `@leyyo/core`, label
  `uploader`, also without listeners: `file_chunked_uploads_started_total`,
  `file_chunked_uploads_completed_total`, `file_chunked_uploads_expired_total` (by the number of
  ids). They are created at their first use and measure only once the application plugs a
  metrics package into the core (`@leyyo/app-infra`); a metrics package that refuses a counter is
  logged and never fails an upload.

### Waits are bounded (2026-11-27)

- A completion streams the chunks into the bucket's `put` through a `PassThrough`; a write that
  fills it waits for `drain`. A `put` that failed before it read (a bucket never connected: its
  `BucketUnavailableError`) destroyed the stream, `drain` never came, and the last `PATCH` never
  answered, over real HTTP and through `inject` alike (found by leyyo-site, 2026-11-27). The wait
  now ends on `drain`, on `close` (the put failed: its error is the answer, 503 for an unavailable
  bucket) or after the uploader's `completionLeaseMs`, past which another call may take the
  completion over anyway. The temp file of `as: 'path'` waits the same way.
- `completionLeaseMs` bounds each stall of an assembly, never the whole of it (2026-12-10): every
  chunk read or taken by the put, every native part written renews the wait (`StallDeadline`), so
  a slow but progressing large upload completes; a read, a part write or a storage call that hangs
  for the lease fails with `ChunkedUploadStalledError` (504) and the upload is kept for a repeat.
  `putPart` of `@leyyo/bucket` takes no signal: a hung part write is left behind at its stall, so
  it never holds the upload's writer slot of the pod; its late write may still land (see the
  cursor check of the part cutter). Stored bytes that do not add up to the length are
  `ChunkedUploadCorruptError` (409) and end the upload like a lost part.
- The completion claim is renewed by progress (2026-12-10): `StallDeadline` renews it through
  `ChunkStore.renewClaim` (fenced by the claim's token) at most every third of the lease, and the
  completion renews it once more before the save and the handler; before, `claimedUntilMs` was set
  once, so an assembly longer than the lease was taken over by a retry or a `HEAD` and a
  termination could remove an upload still completing. A failed handler deletes its object
  before it releases the claim. The path and bucket forms check the length like the buffer form.
  A part write left behind at a stall is waited for (half the lease) before its number is written
  again on the pod; across pods a late write may still land.
- A chunk is read from `rawBody` first (the bytes as sent), else the body as bytes, an
  `ArrayBuffer` or a text: a server that took the body for text (the in-memory server given
  `rawBody` only) no longer hands over 0 bytes.
- The shared suite sends every request with a time limit and has a route without an owner; a
  hang fails a test instead of the run.

## Upload validators and the probe (2026-11-26, from leyyo/bucket-mono)

The rules of an upload (the file name, allowed and banned media types, sizes, image dimensions,
video durations) are validators of the input pipeline, in `@leyyo/file-upload`: `@IsFileName`,
`@MediaTypeIn`, `@ImageDimensions`; sizes and durations use `@Min` / `@Max` of
`@leyyo/rule-validator`. Validators of leyyo/core are synchronous and see a value, so what needs
the bytes is apart, in `@leyyo/file-probe`: the media type from the magic bytes (`file-type`,
SVG from its start, by a linear scan with a 4096-byte cap since the former expression
backtracked exponentially on about 300 bytes of comments, 20-10), the stored type
(`storedType`: the detected type, a declaration it contradicts refused), the image size from the header (`image-size`, chosen over `sharp` for having
no native library) and the video duration through ffprobe (from the image of the application).
`sniff(head, declared)` answers the same rule as `storedType` without throwing (`{ detected,
isMatch }`), for the HTTP server: importing the package keeps `fileProber` on `globalThis` under
`FILE_PROBER_KEY`, where `@leyyo/server` finds it (the server never depends on this package, as it
finds `@leyyo/protect`) and checks the content of each file of an `@Upload({ types })` field, so a
program sent as `image/png` to a plain form route is refused (file-215, 2026-12-10; file-t229,
file-t230, server-t551). Without the import the server warns of each such route once at start.
The probe fills a `FileProbe`; the same validators check it as they check what the client declared
at the start, so a rule is written once and runs at both stages. The upload flow (sessions,
chunks, idempotency) is `@leyyo/file-chunked`.

`fileProber.check(Class, source)` reads what the rules of a class need and runs them: the type
and an image's size always (cheap), a duration only for a `durationSeconds` field, a virus scan only
for a field with `@IsVirusFree` of `@leyyo/scanner` (leyyo/scanner-mono, an optional peer loaded
only then). The validator stays synchronous: it checks the result `check` put into its field and
fails when there is none, so skipping `check` never lets a file through unscanned.

The packages moved here from leyyo/bucket-mono (`@leyyo/bucket-upload`, `@leyyo/bucket-probe`) on
2026-11-26: they need no storage, and the flow that uses them lives here. Their tests keep their
`bucket-t…` ids. Their names were kept at first and moved to this repository's namespace on
2026-12-02, while the packages are 0.x: the validators are `leyyo.file.upload.IsFileName`,
`leyyo.file.upload.MediaTypeIn` and `leyyo.file.upload.ImageDimensions` (before
`leyyo.bucket.*`), their text root `leyyo.file.upload.error` (before `leyyo.bucket.error`), and
the developer error keys of the probe `leyyo.file.probe.ffprobe-missing`, `...probe-content-missing`,
`...probe-location-missing`, `...scanner-missing` and `...scanner-objects-unsupported` (before
`leyyo.bucket.*`), under `leyyo.file.probe` like its texts. A consumer sees the new FQN in the
`rule` of a violation and in the text keys: a front end or an application that overrides the
texts (`leyyo.bucket.error.MediaTypeIn`) or matches a rule or an error key by its name renames
it. The `leyyo.bucket.*` names that remain (`leyyo.bucket.not-found`) are errors of
`@leyyo/bucket` itself.

## The file hook (2026-11-27)

Files are records of an outside file service; Leyyo keeps none. `@leyyo/file` defines the port,
`FileHook`, that the service's SDK implements and the application attaches; Leyyo calls it.

### What is the service's, not Leyyo's

- Where a file's bytes and record live, its visibility, its links (public, signed, revoked), who
  may read it, listing and filtering files, the service's own chunked uploads.
- Its owners and its state: `newly` after `save`, `claimed` while a record keeps it, and when a
  `newly` file nobody claimed expires, or a released one is deleted.
- `ruleId` of a save is an id only the service interprets (who may read the file, how long a
  `newly` one waits).

### The port

- Required: `lookups(ids)` (many ids in one call; `lookup(id)` over it), `save(content, input)` (a
  `newly` file; `idempotencyKey` gives the same file again, `location` tells where an upload put
  the bytes), `claim({ owner, files })`, `release({ owner, files? })` (without `files`: every
  file of the owner) and `delete(ids)`. An owner is `{ urn, id }`: the entity's FQN with its
  isolation values (`velo.shop.Order:t1`), and the record's id.
- Optional, each with a flag a caller checks first: `info` and `exists` (`hasInfo`), `content(id,
range?)` for downloads through the service (`hasContent`), `replace(id, content, { version })`
  (`hasReplace`). A hook has one when it overrides the method, so the flag can never lie; without
  it the call is the developer error `leyyo.file.hook.unsupported`.
- The names follow the SDK of a file service the user has (claim and release, `ruleId`,
  `idempotencyKey`), so such an SDK implements the hook directly.
- Every call may come again: `claim`, `release` and `delete` are idempotent.

### The wiring (`prv.6`, `dsr`)

- `AcmeFileHook.create(name?)` of the SDK returns a `FileHookSetup`; `.attach()` adds the hook to
  `fileHooks`, a pool by name with `main` as the default; a setup left without `.attach()` is
  attached at bootstrap (`FileHookHost`), which then opens every hook and closes them at shutdown.
  A hook attached after that is opened as it is attached (below, "What is attached late").
  The setup checks the caller (`attachGuard`, `skipCreator`): only the application attaches.
- `FileHookMemory` of `@leyyo/file/testing` is for tests only (`prv.6.8`, `prv.6.11`): it keeps the
  files and every call, deletes a file once its last owner released it, and `expireNewly()` plays
  the service's expiry.
- The pool is also on `globalThis` (`FILE_HOOKS_KEY`), so `@leyyo/entity` finds it without a
  dependency (below).

### What is attached late (record-39, 2026-12-24)

Three hosts of this repository act at a stage of the lifecycle. What each did with something
attached after its hook ran, and what it does now:

- **`FileHookHost`** (`@leyyo/file`, bootstrap). A hook attached later (inside a ready hook, or
  while the application runs) was never opened, silently, and still closed at shutdown: a hook
  whose `open` makes its client answered its first call without one. Now `fileHooks` opens a hook
  as it is attached, from `start` until `stop` (`_openLate`, on `createAttachWatch` of
  `@leyyo/core` 2.0.269, as leyyo/lock-mono does): the host waits for these opens at verify
  (`startLate`), so one that fails inside the start stops the start; once the application runs
  the failure is logged as an error (`a file hook attached after the start failed to open`) and
  never thrown into the caller of `attach()`. The shutdown waits for an open still running before
  it closes the hooks (file-t279).
- **`ChunkedUploadHost`** (`@leyyo/file-chunked`, ready). It opens the uploaders, and an uploader
  opens what it names: its target, its hook, its chunk store, the first sweep and the sweep's
  timer. An uploader attached later was never opened: its store's `open` never ran (no folder
  made, no record store reached), its expired uploads were never swept, and a route of
  `as: 'bucket'` answered `leyyo.file.chunked.not-open`. Now `chunkedUploaders` opens it as it is
  attached, the same way (`startLate` at verify; `a chunked uploader attached after the start
failed to open` in the log afterwards; the drain waits for an open still running before it stops
  the sweeps) (file-t280).
  - A chunk store has no hook of its own: only its uploader opens it (`ChunkedUploader.open`), so
    a store attached late is opened with the uploader that names it, which is attached after it.
    A store attached after an uploader that names it cannot happen silently: the start refuses
    the uploader (`leyyo.file.chunked.store-unknown`), or made the memory `main` for it, and the
    late `main` is then `leyyo.file.chunked.store-name-taken`.
  - The memory check (`prd.12`) was handled already and is unchanged: `ChunkedUploader.store`
    checks a memory store whenever the uploader reaches for it (`chunkStores.checkMemory`,
    file-t271), so a memory store that came late is refused at the late open, or at the first
    call of an uploader that never opened.
- **`DirectUploadHost`** (`@leyyo/file-direct`, ready) opens nothing: it checks the routes of
  `@DirectUpload` (the bucket signs links, the hook is attached). A hook or a bucket missing at
  that moment stops the start, so neither can come late.
- **A call while a late uploader opens** (2026-12-24, decided by proposal (2026-12-24)), as the
  engine of leyyo/flow-mono does: a call of a route waits for the open of its uploader
  (`$leyyo.opening`; nothing for an open one, and nothing for one no start opened, which stays
  `leyyo.file.chunked.not-open`). A failed open fails the calls that waited with its error (503
  when the store is unavailable), and the next call opens again, one open for the calls of one
  moment. `OPTIONS` needs no store and does not wait. `isOpen` is now set once the whole open
  ended: before, a first sweep that failed left an uploader that counted as open and had no timer.
  `close` waits for an open still running (file-t281).
- **A class loaded after the start** (2026-12-24, decided by proposal (2026-12-24)): the classes
  of `@Lazy()` controllers are imported at their first call, so their `@ChunkedUpload` and
  `@DirectUpload` routes were never checked. A route is checked once: at the start; at verify for a
  class loaded in a later ready hook (a wrong one stops the start); else at its first call, which
  fails with the same developer error until the setup is right. Not as the decorator runs: the
  uploader, the bucket or the hook may be attached a line later, and a throw there would break the
  import instead of the one route (file-t281, file-t282).

Kept as limits: a `FileHookSetup` made after the start and left without `.attach()` is never
attached (the start attaches what was left, once).

- **A call of a hook that still opens** (2026-12-24): `fileHooks.opened(name)` is `get` once the
  open of a late hook ended; the direct uploads, the downloads and the chunked uploaders take their
  hook through it. Who waits for an open that fails gets its error; a later call goes to the hook,
  whose own errors say what is wrong (its open is not tried again: `open` is the SDK's). `get` never
  waits (file-t283).

### Uploads

- `ChunkedUploader.create().target('frames').hook('main')`: with a target the bytes go
  to the bucket first and `save` is told where (`location`); without one the temp file (or the
  buffer) is streamed into `save`. The upload's id is the `idempotencyKey`, so a repeat of the
  last chunk after a failed handler gets the same file. The handler finds the `FileLookup` in
  `file.lookup`; a handler that returns nothing answers it.
- Without a hook nothing changes: a key, the bytes or a temp file, and no `FileLookup`.

### Entities (leyyo/entity-mono)

- `@FileRelation({ hook?, isMany?, isWrapped? })` marks a file field: `FileRef` (`{ id }`), a
  list of them, or `FileRefWrap` (`{ lookup: { id }, custom }`; reads give `FileWrap`). Both
  ways to extend stay: a field of the file itself extends `FileLookup`; a field of its use in one
  record goes into `custom`.
- A write stores only the ids, checks the files it gains with one `lookups` per hook (a missing
  file is `RelationNotFoundError`), and writes one `entity.files-changed` event in the record's
  transaction: per hook the files gained (one `claim`) and lost (one `release`). A removed record
  releases everything (`release` without files); a trashed one keeps its files, so it can come
  back, until the trash is purged.
- The claims go through the outbox only, never straight after the write: the event commits with
  the record, the relay hands it to `EntityWorker` (in the process, or through the broker), which
  calls the hook; a failed call fails the event, which is tried again with backoff and parked
  after `maxAttempts` (logged as an error). Its key is the record's URN with `#files`, so the
  calls of one record keep their order without waiting behind its other events while the
  service is down. A direct call after the write was dropped: a failed one left to the outbox
  could run after a later write's call and claim a file the record had already let go.
- Reads turn the refs into `FileLookup`s through `lookupSources.file(hook)`, in parts of
  `RelationSettings.partSize`, never cached (a link may be signed and expire); a file the service
  lacks is `?{id}`, as a relation is.
- `@leyyo/entity` never imports `@leyyo/file`: it reads `fileHooks` on `globalThis` and calls a
  hook by its shape (`EntityFileHook`), so an application without files installs nothing more.
  An entity with file fields and no hook attached stops the start
  (`leyyo.entity.file-hook-missing`, `RecordStoreHost`).

## Downloads, archives and exports (2026-11-27)

`@leyyo/file-download` answers files on routes of `@leyyo/server`; `@leyyo/file-xlsx` adds XLSX
to its exports. Every answer is a stream: the server writes the chunks of a route with its own
media type that returns an async iterable as the body, with back pressure, and stops the iterator
when the client goes away.

### Decisions

- **One decorator for one file and many:** `@FileDownload` reads what the handler returns: a
  string or `{ key, name? }` is a bucket key, `{ id, name? }` a file of the file hook (a
  `FileRef`, a `FileLookup`), a list of them a zip. The route's own decorators give the path and
  the security, which runs first; the decorator is an interceptor tagged `answers-result`.
- **Headers before bytes:** the file is found (`lookups` in one call per hook, `stat` per key) and
  every header set before the chunks are returned; a missing file is 404 before the first byte,
  also in a zip. The bytes are opened only then (`content(id, range)` of the hook, `get` of the
  bucket), and the content stream of a zip entry only when the archive reaches it.
- **`Content-Disposition` is `@leyyo/server`'s:** `httpDownload.attach`, one copy (RFC 6266,
  `filename*` for non-ASCII). `auto` is `inline` only for the types of `mediaTypes.isInlineSafe`
  (raster images, PDF); SVG, HTML and text are attachments, so a user's file is never a page of
  the service. `nosniff` on every answer.
- **Ranges and tags (RFC 9110):** one `bytes` range is answered with 206; several, another unit or
  a header that does not parse answer the whole file, which the RFC allows, instead of
  `multipart/byteranges`, which download managers and players rarely ask for. A range past the end
  is `FileRangeError` of `@leyyo/server` (416, `Content-Range: bytes */size`), one copy with the
  static files. `If-None-Match` compares weakly (304), `If-Range` strongly.
- **Entity tags:** a bucket key has the storage's; a file of the hook a hash of its id, its
  version (when the hook has `info`) or else its size, and its media type. A file service whose
  `replace` keeps the size changes the version, so a tag never outlives the content.
- **Redirect by default:** a lookup with a signed HTTP(S) `url` answers 302, so the bytes go from the
  storage to the client; `mode: 'stream'` sends them through the service (a link that must not
  leave the network, a storage the client cannot reach). A `url` of another scheme is streamed.
- **Names (file-3):** the decorator's, the handler's, the lookup's, else
  `{service}-{yyyyMMdd-HHmmss}.{ext}` in UTC, never the framework's name. `fileNames` and the
  table `mediaTypes` live in `@leyyo/file`, so the direct uploads clean names with the same code.
  An extension of another type is replaced rather than kept (`report.pdf` sent as PNG is
  `report.png`): a name that says PDF over PNG bytes misleads the user and the OS.
- **`checkContent`:** reads up to 512 KiB of the start (a second read, also for a range) and
  compares the probe's type with the stored one: a type the prober finds must be the stored type,
  a stored type with magic bytes must have them. 409, since the stored file is wrong, not the
  request. Off by default; the probe at the upload is the first line.

### The zip writer

- Written here, about 300 lines, no dependency. `archiver` (with `zip-stream`,
  `compress-commons`, `readable-stream`, `lazystream`, ...) brings several packages; `yazl` is
  small but unmaintained since 2018; `jszip` builds in memory. A download archive needs only
  stored entries, which take no CPU and no zlib stream per entry.
- Store only: images, video, PDF and office files are compressed already; deflate would cost CPU
  for a few percent. An option can come when a use case needs it (`node:zlib` deflate-raw).
- Data descriptors (bit 3), so an entry is written as it is read; CRC-32 of `node:zlib`
  (Node.js 22.2+). UTF-8 names (bit 11). ZIP64 only where needed: an entry of unknown size or
  over 4 GiB, an offset past 4 GiB, more than 65,535 entries; an entry of known size below 4 GiB
  stays plain, which old tools read. `zip64: 'never'` (the XLSX package) refuses what would need it.
- An entry whose content is not of the size the service told fails the archive
  (`ZipEntrySizeError`): the head is gone, so the stream ends and the client sees a broken
  download rather than a wrong file.
- Names are unique without case (`a.png`, `A (2).png`), so an archive unpacks the same on macOS
  and Windows.

### Exports

- `@FileExport({ columns, format, fileName })`: the handler returns rows (an async iterable, a
  cursor, or a list); each column has a `key`, a `header` (fixed or `(locale) => string`, read
  once in the caller's language) and an optional `value`. Formats implement `ExportFormat`
  (`mediaType`, `write(headers, rows)`).
- CSV (RFC 4180) with a UTF-8 BOM by default (Excel reads UTF-8 only with it) and a `'` before a
  text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return (OWASP CSV injection);
  numbers are not touched.
- XLSX is a workspace of its own so a CSV export installs nothing more; it has no dependency
  either: SpreadsheetML with inline strings (a shared string table grows with the rows and must
  be written after the sheet), one sheet, the header bold and frozen, dates as date cells. Chosen
  over `exceljs` (its streaming writer brings `archiver`, `unzipper`, `jszip` and more) and
  `xlsx`/SheetJS (whole workbook in memory, its npm package frozen at an old version).
- A sheet holds 1,048,576 rows: past it the stream ends with `XlsxRowLimitError`; such a list is
  exported as CSV.

## Direct uploads (2026-11-27)

`@leyyo/file-direct`: the client sends the bytes to a signed `put` link of the bucket, so a
large file never passes through a pod.

- **A decorator, no setup:** `@DirectUpload(options)` adds `POST <path>` (the link) and
  `POST <path>/:uploadId/complete` to the method, like `@ChunkedUpload`. There is no state to set
  up: no store, no sweep, the bucket and the hook are named and found in their pools
  (`buckets`, `fileHooks`); `ChunkedUploader` needs a setup for its store of chunks.
  `DirectUploadHost` checks at the start that each route's bucket signs links.
  `complete` is a segment of its own so `POST <path>/:uploadId` of one route never takes
  `POST <path>/other` of another route on the same controller.
- **Stateless:** the upload id is 24 random bytes (base64url) and the declared name; the waiting
  object's key is `{incomingPrefix}{SHA-256 of the owner, 22 characters}/{id}`, so another
  caller's completion finds nothing (404, never 403) and a forged id finds nothing either. Nothing
  is written between the two calls; abandoned objects are removed by a lifecycle rule of the
  bucket on the incoming prefix.
- **Checks at both ends:** the declared rules before the link, and again at the completion on
  what the object is (its size, the media type the link bound); the content rules through
  `fileProber.check` on the first bytes (a range read) and, for a scan, a stream of the object.
  A failure deletes the object. The size: `maxSizeBytes` before the link and at the completion,
  and the link binds the declared size exactly (`contentLengthBytes` of `signUrl`) where the
  driver can (`canBindSize`); on Azure, which cannot, the completion is the only check.
- **Driver-agnostic clients:** `DirectUploadLink.headers` holds every header the upload must send
  as it is (`Content-Type`; `x-goog-content-length-range` on GCS; `x-ms-blob-type` on Azure), read
  from `bucket.tech`. A method of the bucket that gives these headers would keep the knowledge in
  the drivers; until then it is here, in one place.
- **Check and move one version (20-51):** the signed link stays valid while the completion runs,
  so the object checked and the object moved could differ. The completion copies the sent object
  first to `{incoming}.{random}.hold`, a key no link can write and no other call shares, runs
  every check (stat, declared rules, stored type, content rules) on that copy and moves exactly
  it (`copy(hold, key, { canOverwrite: false })`). A copy is one version of its source on every
  driver (S3 and its vendors, GCS and Azure copy server side; the file system and SFTP copy the
  immutable data file the metadata names; the memory bucket the entry), so no driver needs a
  conditional copy and none is refused. Chosen over an ETag condition on the copy, which
  `@leyyo/bucket` lacks (`BucketCopyOptions` has only `canOverwrite`) and the file system and SFTP
  could only approximate; the cost is one more server-side copy. A file already under the key is
  never replaced: the copy finding one answers as a repeat.
- **Stored type (20-52):** `fileProber.storedType(info.contentType, detected)` on the copy: the
  bound type must agree with the content, else 422 `FileTypeMismatchError` and the object is
  deleted. Refused rather than stored under the detected type: `BucketCopyOptions` cannot change
  the type of a copy, and rewriting the object through the pod would undo the point of a direct
  upload. The hook saves the stored type.
- **Completion:** after the checks a marker `{incoming}.done` is written in the caller's folder,
  then the copy goes under its key and the sent object is deleted; the file is saved through the
  hook with `location` and the id as `idempotencyKey`; the content given to `save` is opened only
  when the service reads it, so a service that takes the location never streams.
- **Repeat (20-50):** a completion repeated after the move (no sent object) needs the marker in
  the caller's own folder, then finds the file under its key and gets the same lookup. Before
  this the repeat read `keyOf(...)` alone, so another caller knowing the id took the file (the
  default key `files/{id}` holds no owner). Chosen over an HMAC on the id (a secret to set up and
  rotate) and over the owner in the default key (a custom `keyOf` would stay open). The marker is
  written before the copy to the key, so a crash between them still lets the repeat succeed; it
  lives as long as the lifecycle rule of the incoming prefix. The marker holds the key and the name
  (2026-12-24): the name in the id is the caller's own to change, so a repeat under another name is 404.
  It is create-only and deleted only by the call that wrote it, when the file that took the key has
  other bytes than the checked copy: two completions at once are one upload, not a taken key.
  After the copy the marker gets the entity tag of the file, before the sent object is deleted, and a
  repeat needs the file under the key to have it (file-t337): a `keyOf` may give uploads of several
  callers one key. Without the tag the bytes decide, while the sent object is there. The tag was
  chosen over a SHA-256 in the marker: a hash would stream every upload through the pod.
