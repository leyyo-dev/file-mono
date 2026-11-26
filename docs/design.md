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
- **Setup:** the storages are wired the leyyo way, `ChunkedUploader.create(name?).store(...)
.target(...).options(...).attach()`, each setup method once; a route names its uploader only
  when there are several (`uploader`, `main` by default). The pool `chunkedUploaders` holds them.
  `ChunkedUploadHost` starts them at ready; a setup never attached, a missing uploader, a chunk
  over a limit or `as: 'bucket'` without a target stops the start.
- **Chunks in a database, always:** the next chunk of an upload may reach another pod, so the
  sessions and the chunks live in a database every pod shares (`ChunkStore`), never in a pod's
  memory, a temp folder or a cache (`g:cas.1.3:r`). `@leyyo/file-chunked-sql` is the first store;
  the memory store is for tests only (`/testing`, `prv.6.11`).
- **Target optional:** with a target bucket the chunks are streamed in order into its `put` at the
  end, so the storage's own multipart upload runs under it (S3 and every S3-compatible storage,
  and every other driver of `@leyyo/bucket`); the handler gets the key. Without one the route
  takes `as: 'buffer'` (the bytes, with a hard `maxSizeBytes` of at most 256 MiB, refused at the
  creation) or `as: 'path'` (a temp file of mode 0600 with a random name, removed when the call
  ends unless moved). The chunks are deleted from the database after every completion.
- **Chunk size:** `chunkSizeBytes` bounds a `PATCH` body (413) and must fit the server's
  `bodyLimitBytes` and the store's row limit (`maxChunkBytes`); it is not the storage's part
  size, since the chunks are put together before the put. Native multipart parts kept across
  requests (S3 `UploadPart`, GCS resumable sessions, Azure blocks) would skip the database copy;
  they are a later step behind the same `ChunkStore` seam.
- **Rules:** `rules.declared` runs at the creation on `{ name, mediaType, sizeBytes }` from
  `Upload-Metadata` (`filename`, `filetype`) and `Upload-Length`; `rules.content` runs at the end
  through `fileProber.check` of `@leyyo/file-probe`. Two classes, as `@leyyo/file-upload` shows
  them, since a class-level rule (`@ImageDimensions`) cannot run before the bytes. A failed content
  check removes the file and the upload (422).
- **Owner:** the caller who created an upload is the only one who sees it (`owner`, the `sub`
  claim by default); another gets 404, never 403, so an id is not confirmed. Without a caller the
  random address is the capability and the limit per caller counts by the client's address.
- **Ids:** 24 random bytes, base64url (192 bits); never in error params or logs.
- **Offsets:** a chunk is appended with the conditional move of the offset in one transaction, so
  of two calls at one offset one wins. A wrong offset is 409.
- **Repeats:** the store keeps where the last chunk started and its SHA-256; the same chunk again
  (a lost answer) is answered again without writing it twice, also after the completion, while
  the finished record is kept (`doneKeepMs`, 1 hour).
- **Completion:** one call of all the pods claims it for `completionLeaseMs` (another gets 423);
  the handler's result is the answer of the last `PATCH`. A failed handler removes the file and
  gives the upload back, so the client's retry of the last chunk completes it again.
- **Limits** (`prd.6.1`): `maxSizeBytes` per route (1 GiB by default), `maxActivePerCaller` per
  uploader (10, 429 past it), `Upload-Metadata` at most 64 keys and 8 KiB, the memory store at most
  10,000 uploads.
- **Expiry:** an upload lives `expiresInMs` (24 hours) after its last chunk; expired uploads and
  their chunks are swept at the start and every `sweepIntervalMs` (a light, unref'd timer, like
  the sweeps of leyyo/bucket-mono; the scheduler is not needed for one query a minute), and an
  expired one met by a call is removed then.
- **Errors:** one class per kind, extending the HTTP class of its status, with texts in
  `assets/i18n/en.json`; every answer, errors too, carries `Tus-Resumable`.

### Where Leyyo departs from tus

- No `OPTIONS` of our own: the HTTP server answers `OPTIONS` (CORS, `Allow`). The creation's answer
  carries `Tus-Version`, `Tus-Extension` and `Tus-Max-Size` instead.
- `GET <path>/:uploadId` answers like `HEAD` (the router serves `HEAD` with the `GET` route).
- No `Upload-Defer-Length` (400): the declared rules check the size before a byte is sent.
- No `creation-with-upload`, `checksum`, `concatenation` and no `X-HTTP-Method-Override`.
- The last `PATCH` answers what the handler returns (200 with a body), not always 204;
  tus-js-client takes any 2xx and gives it as `lastResponse`.
- A repeated last chunk is answered as accepted instead of 409.
- A chunk larger than `chunkSizeBytes` is refused (413) instead of stored in part; tus-js-client
  must be given a `chunkSize`.

### Extension points (`prd.2.3`)

- `ChunkStore`: a store of another database implements it and runs `chunkedUploadSuite`.
- `keyOf`, `owner` and `probe` (a scanner, ffprobe) per route; `.options(...)` per uploader.
- Hooks of an upload's life (created, completed, expired) are not there yet (`file-*` todo).

## Upload validators and the probe (2026-11-26, from leyyo/bucket-mono)

The rules of an upload (the file name, allowed and banned media types, sizes, image dimensions,
video durations) are validators of the input pipeline, in `@leyyo/file-upload`: `@IsFileName`,
`@MediaTypeIn`, `@ImageDimensions`; sizes and durations use `@Min` / `@Max` of
`@leyyo/rule-validator`. Validators of leyyo/core are synchronous and see a value, so what needs
the bytes is apart, in `@leyyo/file-probe`: the media type from the magic bytes (`file-type`,
SVG from its start), the image size from the header (`image-size`, chosen over `sharp` for having
no native library) and the video duration through ffprobe (from the image of the application).
The probe fills a `FileProbe`; the same validators check it as they check what the client declared
at the start, so a rule is written once and runs at both stages. The upload flow (sessions,
chunks, idempotency) is `@leyyo/file-chunked`.

`fileProber.check(Class, source)` reads what the rules of a class need and runs them: the type
and an image's size always (cheap), a duration only for a `durationSeconds` field, a virus scan only
for a field with `@IsVirusFree` of `@leyyo/scanner` (leyyo/scanner-mono, an optional peer loaded
only then). The validator stays synchronous: it checks the result `check` put into its field and
fails when there is none, so skipping `check` never lets a file through unscanned.

The packages moved here from leyyo/bucket-mono (`@leyyo/bucket-upload`, `@leyyo/bucket-probe`) on
2026-11-26: they need no storage, and the flow that uses them lives here. Their validator FQNs,
text root (`leyyo.bucket.error`) and developer error keys (`leyyo.bucket.ffprobe-missing`, ...)
keep their names, and their tests their `bucket-t…` ids.
