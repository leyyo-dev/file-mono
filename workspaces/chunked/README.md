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

          ░██                           ░██                       ░██
          ░██                           ░██                       ░██
 ░███████ ░████████ ░██    ░██░████████ ░██    ░██░███████  ░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██░██    ░██
░██       ░██    ░██░██    ░██░██    ░██░███████ ░█████████░██    ░██
░██    ░██░██    ░██░██   ░███░██    ░██░██   ░██░██       ░██   ░███
 ░███████ ░██    ░██ ░█████░██░██    ░██░██    ░██░███████  ░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 upload
🟩 chunked
🟩 resumable
🟩 tus
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-chunked

Chunked, resumable uploads on routes of `@leyyo/server`, by the
[tus protocol 1.0](https://tus.io/protocols/resumable-upload): a front end sends a large file in
chunks with [tus-js-client](https://github.com/tus/tus-js-client) or [Uppy](https://uppy.io),
picks up where it stopped after a cut, and the handler of the route gets the finished file once,
checked by the rules of `@leyyo/file-upload` and `@leyyo/file-probe`. A service that does not
install the package has none of it.

```ts
import { Field, Output } from '@leyyo/core';
import { Controller } from '@leyyo/server';
import { BucketS3 } from '@leyyo/bucket-s3';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import { IsFileName, MediaTypeIn } from '@leyyo/file-upload';
import { ChunkedUpload, ChunkedUploader, type ChunkedFile } from '@leyyo/file-chunked';
import { ChunkedRecords } from '@leyyo/file-chunked-records';

// The application: where the sessions and chunks live (a record store, any database of
// @leyyo/entity), where the files go.
PostgresRecordStore.create().database('main').attach();
BucketS3.named('frames').configure(BUCKET_S3_FRAMES_CONFIG).attach();
ChunkedRecords.create().configure({ store: 'main' }).attach(); // the chunk store main
ChunkedUploader.create().target('frames').attach();

class FrameStart {
  @Field('string')
  @IsFileName()
  name!: string;
  @Field('string')
  @MediaTypeIn({ allow: ['image/*'] })
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
}

class FrameContent {
  @Field('string')
  @MediaTypeIn({ allow: ['image/png', 'image/jpeg'] })
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
}

@Controller({ path: '/bikes' })
class BikePhotoController {
  @ChunkedUpload({
    path: '/photos',
    chunkSizeBytes: 8_388_608, // 8 MiB per PATCH
    maxSizeBytes: 104_857_600, // 100 MiB per file
    rules: { declared: FrameStart, content: FrameContent },
    keyOf: (u) => `bikes/${u.id}`,
  })
  @Output(BikePhotoDto)
  async uploaded(file: ChunkedFile): Promise<BikePhotoDto> {
    return this.photos.add(file.key, file.mediaType, file.sizeBytes); // the file is in the bucket
  }
}
```

```js
// The browser
new tus.Upload(file, {
  endpoint: '/bikes/photos',
  chunkSize: 8 * 1024 * 1024, // at most chunkSizeBytes of the route
  metadata: { filename: file.name, filetype: file.type },
  onSuccess: ({ lastResponse }) => show(JSON.parse(lastResponse.getBody())),
}).start();
```

## Routes

`@ChunkedUpload({ path })` adds the routes below to the method, which takes no route, `@Input` or
`@BodyLimit` of its own; every one runs the security of the method and its class first.

| Route                                           | tus         | Answer                                                                                                          |
| ----------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `POST <path>`                                   | creation    | 201, `Location`, `Upload-Expires`, `Tus-Version`, `Tus-Extension`, `Tus-Max-Size`                               |
| `HEAD <path>/:uploadId` (`GET`)                 | core        | 200, `Upload-Offset`, `Upload-Length`, `Upload-Metadata`, `Cache-Control: no-store`                             |
| `PATCH <path>/:uploadId`                        | core        | 204 with `Upload-Offset`; the last chunk answers what the handler returns (200), or 204 when it returns nothing |
| `DELETE <path>/:uploadId`                       | termination | 204, then 404                                                                                                   |
| `OPTIONS <path>` and `OPTIONS <path>/:uploadId` | core        | 204, `Tus-Version`, `Tus-Extension`, `Tus-Max-Size`, `Allow`                                                    |

Every answer carries `Tus-Resumable: 1.0.0`; a request without it is 412, but `OPTIONS`, which
never names the version. A CORS preflight (`OPTIONS` with `Access-Control-Request-Method`) is
answered by the HTTP server before any route, with its CORS rules, so it never reaches the route;
a plain `OPTIONS` gets the CORS headers as every answer does (file-t256). The `OPTIONS` routes run
the security of the method like the others.

A chunk whose body is cut (the client went, the server cut a stalled request) keeps the bytes that
arrived before the cut, as tus servers do: `@leyyo/server` hands them to the `PATCH` route, which
appends them and moves the offset, so `HEAD` reports it and the client sends only the rest. A
`HEAD` that comes while a chunk of its upload is being written in the same process waits for that
write, so a client asking right after a cut gets the offset after the cut, never the one before
it (file-t232); a write on another pod is not waited for. Every
store keeps a cut chunk as it is; with native parts the full parts are in the bucket and what is
under a part of `partBytes` waits in the chunk store (file-t288), so the bucket's minimum part size never meets a cut
chunk. It needs a `@leyyo/server` that keeps cut chunks (the release after 2.0.78); an older one
drops a cut chunk whole and the client sends it again.

The type of the answer is the method's: `@Output(BikePhotoDto)`, or its return type recorded by
`leyyo extract` (which reads the routes and the `@Input` that `@ChunkedUpload` adds, so the method
needs no route decorator of its own). Only the answer of the completion is checked against it; the
other steps answer with headers and no body and are never checked (`ANSWERS_STEPS_TAG` of
`@leyyo/core`), so `@Output(BikePhotoDto)` needs no `| undefined` (file-t167).

## Options of the route

| Option             | Default                             | What it does                                                                                             |
| ------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `chunkSizeBytes`   | required                            | the largest `PATCH` body (413 past it); the client's `chunkSize` is at most this                         |
| `maxSizeBytes`     | 1 GiB                               | the largest upload (`Upload-Length`, 413 at the creation); required with `as: 'buffer'`, 256 MiB at most |
| `path`             | `''`                                | below the class's base path                                                                              |
| `uploader`         | `main`                              | the `ChunkedUploader` of the route                                                                       |
| `as`               | `bucket` with a target, else `path` | how the handler gets the file: its key, its bytes or a temp file                                         |
| `rules`            | none                                | `declared` checked at the creation, `content` at the end (`fileProber.check`)                            |
| `keyOf`            | the upload's id                     | the key in the target bucket; one without the upload's id is shared, see "Shared keys"                   |
| `owner`            | the `sub` claim of the caller       | who may go on with an upload; without a caller the address is the only key                               |
| `probe`            | `{}`                                | options of `fileProber.check` (a scanner, ffprobe)                                                       |
| `ruleId`           | none                                | a rule of the file service, passed to `save` of the uploader's file hook                                 |
| `shouldKeepAnswer` | `true`                              | keep the completion's answer to answer a repeat of the last chunk again (see "What happens when")        |

`chunkSizeBytes` is not the part size of the storage. Without native parts (below) the chunks are
kept in the database of the uploader, and at the end they are streamed in order into the bucket's
`put`, whose driver uploads in parts of its own (S3 and every S3-compatible storage: parts of at
least 5 MiB but the last, through `Upload` of the AWS SDK). A chunk must fit the row limit of the
store, which the start checks. The server's `bodyLimitBytes` (1 MiB by default) does not bound it:
the routes carry `@BodyLimit(chunkSizeBytes)`, which replaces the server's limits for them (larger
or smaller; `route.bodyLimitBytes` of `routesOf`), so the server's limit stays small for the other
routes (file-t255). The `PATCH` body is the chunk itself, with no framing, so the limit is exactly
`chunkSizeBytes`. A `@BodyLimit` on the class does not reach these routes, and one on the method is
refused when the class is decorated (`leyyo.core.decorator.repeated`, file-t257). It needs
`@leyyo/server` 2.0.126 and `@leyyo/common-http` 2.0.81 or later.

## Native parts

With `as: 'bucket'`, a target bucket that has multipart uploads (`hasMultipart` of
`@leyyo/bucket` 2.0.50 or later: S3 and its vendors, Azure, GCS, the file system and SFTP drivers,
the memory bucket) and a file larger than one part, the chunks go to the bucket's multipart upload
while they arrive, so the file is never copied a second time at the end (file-t139):

- The creation (`POST`) starts the multipart upload under the key of `keyOf` (the upload's id by
  default) with the declared `filetype` (the completion refuses content that contradicts it, see
  "The stored type"), and keeps its key, upload id and part size with the
  upload (`multipart` of the record).
- A chunk that fills a part goes to `putPart` without the store in between: its bytes gather in
  memory behind those the store holds under a part, and the store then moves the offset and keeps
  the part in one write (`appendPart`). Only what is left under a part goes to the store
  (file-t285), whatever the chunk size (file-t294).
- The store takes a chunk first, and the parts are cut from it (`keepPart`), when the chunk fills
  no part, has no `Content-Length`, or a part could not be written before. The same for a client
  that needs more than a second for a part, or that stops for 100 ms in the middle of one, where the
  store writes bytes as they arrive (`appendStream`), so a slow client holds no part of memory
  (file-t293) and one that stopped has what it sent in the store (file-t349).
- An offset is told only once its bytes are in the store or in the bucket, so a killed process never
  takes back a byte an answer counted. It loses at most the part it was gathering from a client that
  was still sending, or writing; the client sends it again from the offset `HEAD` answers
  (file-t286).
- The parts of an upload are read into one buffer of the part size, its own: `putPart` keeps no
  reference to the bytes once it settles (`@leyyo/bucket` 2.0.50), so the next part fills it
  again. An upload in flight therefore holds one part of memory (5 MiB for files up to 48.8 GiB)
  until its last part, its removal, or 5 seconds without a part. A part write that fails or is
  left behind at a stall keeps its buffer to itself; the next part gets a new one (file-t277,
  file-t278).
- The completion writes the rest as the last part, marks the upload assembled and calls
  `completeMultipart`. The head the probe reads is read back from the finished object with one
  ranged `get`.
- The part size is one size for every part but the last (R2 needs it):
  `max(minPartBytes, 5 MiB, ceil(lengthBytes / maxParts))`, rounded up to whole MiB, with the
  `partLimits` of the bucket. A 3 GiB file on S3 (5 MiB, 10000 parts) has parts of 5 MiB (615
  parts, the last 2 MiB); a 100 GiB file has parts of 11 MiB, since 10000 parts of 5 MiB would
  hold only about 48.8 GiB.
- A file of one part or less, a part size over `maxPartBytes`, a target without multipart uploads
  and the forms `buffer` and `path` take the old path: the chunks are put together at the end.

What happens when, with native parts:

- A part that fails to write, or takes longer than 30 seconds (for each started 64 MiB of it, at
  most `completionLeaseMs`), is logged, its bytes go to the store and the chunk is accepted
  (file-t287, file-t292); the next chunk, or the completion, writes the part again (a part number written again replaces its part). A part
  write left behind at a stall gets its signal aborted, so the driver cuts its request; one that does not let go is waited for, at most half of
  `completionLeaseMs`, before the pod writes that number again, so its late landing never
  replaces the part kept in the store (file-t224); a write hung longer, or one of another pod, may
  still land.
- A handler that fails keeps the object (its parts are consumed by the completion); the repeat of
  the last chunk finds the multipart upload gone and takes the object when its size is the
  upload's.
- An upload removed or expired while one of its parts is written is gone: the chunk answers 404 and
  the multipart upload is aborted again after the part landed (file-t291).
- A termination, the expiry, the sweep and content that breaks the rules abort the multipart
  upload, and delete the object once it was assembled. A failure there is logged; the storage's
  own rule removes the parts of an upload left open (an S3 lifecycle rule
  `AbortIncompleteMultipartUpload`, a GCS lifecycle rule on `.leyyo-parts/`).
- A multipart upload lost before the completion (removed by a rule of the storage), or chunks of
  a part that are gone, end the upload with 404 (`ChunkedUploadNotFoundError`), and the upload is
  removed.

## Shared keys

**Behaviour change (2026-12-24):** a `keyOf` whose key does not hold the upload's id
(`reports/latest.pdf`) may name the file of an earlier upload. Such a file is put together under
`.leyyo-chunked/<id>-<random>` of the target bucket and copied to its key only once its content
passed the rules, before the hook and the handler (file-t322). So an upload that is refused, fails
or expires never removes or replaces the file that was there (file-t321); before, it was written
over first and deleted with the refused one. A handler that fails leaves the new file under its key,
and the repeat of the last chunk writes it again. The copy costs one more request (a file over
5 GiB, which S3 does not copy in one, is streamed through the pod). A process killed in between leaves its
staged object: give the bucket a lifecycle rule on `.leyyo-chunked/`. A key with the upload's id is
written directly, as before; prefer one.

**Behaviour change (2026-12-24):** an upload whose completion died with its pod is completed again
once the claim ran out (`completionLeaseMs`): by `HEAD`, a repeat of the last chunk or an empty chunk
at the full offset (file-t323). Before, `HEAD` answered the full offset, so the client took it as
done, and the handler never ran. The writes to the target bucket get the signal of the stall, so a
write that hangs is cut instead of left running (file-t325).

## Writing a store

The store of a database is `ChunkedRecords` of `@leyyo/file-chunked-records`, on the system
records of any record store; the store of a service without a database is `ChunkedFiles` of
`@leyyo/file-chunked-files`, a folder per upload; `@leyyo/file-chunked-sql` and `@leyyo/file-chunked-document` were
replaced by it on 2026-12-02 (its README says what happens to their tables). A store of its own
implements `ChunkStore`, is added with `chunkStores.attach(name, store)` (by a setup of its own
package, or by the application itself), and runs the shared suites (see "Testing"):

```ts
import { ChunkedUploader, chunkStores, type ChunkStore } from '@leyyo/file-chunked';

const store: ChunkStore = new FolderChunkStore('/var/uploads'); // the application's own store
chunkStores.attach('main', store);
ChunkedUploader.create().store('main').target(target).attach(); // `main` is the default
```

The calls of the fenced completion are required: `open` of the uploader refuses a store without
`settleCompletion`, `renewClaim`, `markAssembled`, `removeInactive` or `appendPart`
(`leyyo.file.chunked.store-completion-unsupported`, naming the missing ones; file-t222).

| Call                             | What it does                                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `renewClaim(id, claim, untilMs)` | moves the completion claim to `untilMs` while the upload is `completing` with the same claim, atomically; `false` when the claim is lost (file-t218)                                |
| `markAssembled(id, claim?)`      | always a boolean: `false` when the upload is gone, has no multipart upload or lost the claim; an answer of `undefined` is `leyyo.file.chunked.store-answer-not-boolean` (file-t221) |

`appendPart(id, write)` keeps a part whose bytes went to the bucket without the store: while the
upload is `uploading` at the offset `write.startBytes`, it keeps `write.part`, moves the offset to
its end and remembers the chunk (`chunkStartBytes` as `lastStartBytes`, `digest`), all in one atomic
change, then drops the chunks the part covers; `false`, with nothing kept, when another call won
(file-t284). The bytes behind such parts come through `append` with `chunkStartBytes`, or
`appendStream` with `chunk` (where the client's chunk starts and the running digest to go on with, a `ChunkDigest` (CRC-32, `createChunkDigest()`)).

Two optional calls (0.2.7) give the store's clock and its own expiry:

| Call      | What it does                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `now()`   | the store's clock in milliseconds; the uploader reads every time from it (`uploader.now()`: expiries, completion claims, the sweep), else from the process clock   |
| `purge()` | removes what expired and needs nothing of the uploader (the `done` uploads kept for repeats), by the store's own expiry; the sweep calls it after the expired ones |

One optional call reads a native part without a buffer per piece (file-236):

| Call                        | What it does                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read(id, fromBytes, into)` | fills `into` with the bytes of the upload from `fromBytes` on and gives how many it wrote; fewer than `into.length` only when the chunks end or are gone before it is full. With it the uploader reads a part straight into the buffer that goes to `putPart`; without it it reads `chunks` and copies them (file-t273) |

**Breaking in 0.2.0, for store authors only.** `ChunkStore` has four new calls, and two calls drop
more. A store written for 0.1 does not compile against 0.2 until it has them.

| Call                     | What it does                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keepPart(id, part)`     | keeps a `ChunkPart` (`partNumber`, `etag`, `sizeBytes`, `endBytes`), then drops the chunks that end at or before `endBytes`; a part of the same number is replaced; nothing when the upload is gone |
| `parts(id)`              | the kept parts of an upload, by their numbers                                                                                                                                                       |
| `markAssembled(id)`      | sets `isAssembled: true` on the record's `multipart`; nothing when the upload is gone or has none                                                                                                   |
| `chunks(id, fromBytes?)` | the chunks from `fromBytes` on (0 by default), the first one cut at it                                                                                                                              |
| `finish`, `remove`       | drop the kept parts of the upload too                                                                                                                                                               |

The record (`ChunkedUploadRecord`) has a new optional field, `multipart`
(`ChunkedUploadMultipart`: `key`, `uploadId`, `partBytes`, `isAssembled?`), which `create` stores
and `find` gives back. The shared `chunkStoreSuite` of `@leyyo/file-testing` checks the new calls;
run it next to `chunkedUploadSuite` (see "Testing").

## The uploader

`ChunkedUploader.create(name?)` (`main` by default) takes, each once, then `.attach()`:

- `.store(name)`: the name of the store in `chunkStores` where the sessions and the chunks live,
  `main` when left out. Before 0.2.15 it took the store itself (`.store(fileChunkStore())`); the
  store is now attached by name (`chunkStores.attach(name, store)`), and the uploader names it. The store is attached on its own and shared by every pod (the next chunk
  may reach another one): `ChunkedRecords.create(name).configure({ store }).attach()` of
  `@leyyo/file-chunked-records`, on any record store, or, for a service without a database,
  `ChunkedFiles.create(name).configure({ folder }).attach()` of `@leyyo/file-chunked-files`
  (pods share it only on a shared volume). Never a cache: the chunks must survive.
- `.target(bucket)`: the bucket the finished files go to, by name, token or object; optional.
- `.hook(hook)`: the file hook of `@leyyo/file` (an optional peer) the finished files are saved
  through, by name in `fileHooks`, token or object; optional (see "Through a file hook").
- `.options({ expiresInMs, doneKeepMs, maxActivePerCaller, sweepIntervalMs, completionLeaseMs, tempDir })`:
  24 hours, 1 hour, 10, 1 minute, 10 minutes, `<os.tmpdir()>/leyyo-chunked` by default.

`chunkedUploaders` holds them (`get`, `find`, `list`). `ChunkedUploadHost` starts them when the
application gets ready: a setup never attached, a route naming a missing uploader, a chunk over the
store's or the server's limit, or `as: 'bucket'` without a target stops the start (file-t26, file-t27, file-t28, file-t29). Expired uploads
are swept at the start and every `sweepIntervalMs`, on a loop of `backgroundWork` (`@leyyo/core`);
a running sweep is deferred work, so the stop of the application waits for it before the store
closes. An uploader attached after the host's ready hook (inside a later ready hook, or while the
application runs) is opened as it is attached, with its store and its sweep: inside the start one
that cannot open stops the start (at verify); once the application runs its failure is logged as
an error and never thrown into the `.attach()` (file-t280). A call of its routes waits for the
opening and fails with its error; the next call opens it again. The routes of a class loaded after
the start (a `@Lazy()` controller) get the checks of the start at their first call (file-t281). Times come from `uploader.now()`: the store's clock when it has one (`ChunkStore.now`, as
the records store does), so every pod judges expiries and completion claims by one clock.

A graceful stop keeps the chunks that were arriving (file-233). The drain of `ChunkedUploadHost`
runs after the HTTP server's (`@OnDrain({ after: [HttpServerHost] })`): the server waits for the
running requests at most its drain time, then cuts their connections, and a cut chunk keeps the
bytes that arrived (`@leyyo/server` reads a cut `application/offset+octet-stream` body as those
bytes, server-t553). The uploads' drain then waits for every chunk being written in the process,
and for one that starts within 100 ms after the last, until its bytes are in the store
(`uploadFlow.settle`; file-t239, file-t247, file-t240), so after the restart `HEAD` answers the byte the
client stood at, as after any cut. The stores close later, at shutdown. A chunk comes to its route
as a stream (`@StreamBody` of `@leyyo/server`): a store with `appendStream` (`@leyyo/file-chunked-files`)
writes it as it arrives, so after a kill (SIGKILL) too the next start keeps the bytes that arrived
(file-234). A store without it (records in a database, the memory store) takes the chunk whole
(`append`) and loses the bytes of a chunk still arriving at a kill. A `Content-Length` larger than
`chunkSizeBytes` or past the upload's length is refused before a byte is written; a streamed body
that turns out larger keeps the bytes before the limit and answers 413.

## Events of an upload

`uploader.on(event, listener)` listens to the uploader's uploads in this process and returns the
function that removes the listener. Every pod sends the events of the calls and the sweeps it ran
itself; nothing goes over the hub.

| Event       | When                                                        | Data                                                                                                                    |
| ----------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `created`   | the creation (`POST`) was stored                            | `ChunkedUploadCreated`: `uploader`, `id`, `route`, `owner?`, `lengthBytes`, `metadata`                                  |
| `completed` | the parts were put together, handed over and stored `done`  | `ChunkedUploadCompleted`: also `form`, `name?`, `mediaType`, `sizeBytes`, `key?`, `bucket?`, `lookup?`; never the bytes |
| `expired`   | a sweep removed uploads, or a call found its upload expired | `ChunkedUploadsExpired`: `uploader`, `ids` (all a sweep removed; none sent when it removed none; one for a call)        |

```ts
const uploader = chunkedUploaders.get('main');
const stop = uploader.on('completed', async (e) => {
  await audit.write({ who: e.owner, what: 'upload', key: e.key, sizeBytes: e.sizeBytes });
});
uploader.on('expired', (e) => quotas.release(e.uploader, e.ids));
```

- Listeners run after the state was stored and are awaited, all at once; one that throws is
  logged and fails neither the upload, the sweep nor the other listeners.
- A `completed` listener runs before the last `PATCH` answers: keep slow work out of it (hand a
  transcode or a mail to a queue), or the client waits for it.
- Counters (label `uploader`, through `metricFactory` of `@leyyo/core`, measured only once the
  application plugs a metrics package into the core, `@leyyo/app-infra`):
  `file_chunked_uploads_started_total`, `file_chunked_uploads_completed_total` and
  `file_chunked_uploads_expired_total` (by the ids removed). They count with or without listeners.

## The finished file

`ChunkedFile`: `uploadId`, `form`, `name` (declared), `mediaType` (from the magic bytes),
`sizeBytes`, `probe`, `checked` (the instance of the content rules), `metadata`, `owner`, and by
its form `key` and `bucket`, `bytes`, or `path` with `moveTo(destination)`. A temp file has mode
0600 and the name the server gives the temp files of uploads (`uploadFiles.newPath` of
`@leyyo/server`: `leyyo-upload-`, the process id, a random part), and is removed when the
handler's call ends unless it was moved. The files a crashed process left in `tempDir` are
removed when the uploader opens after the restart (`uploadFiles.sweep`), as the server removes
those of its multipart uploads.

A `durationSeconds` field in the content rules is read by ffprobe, in every form: an object in a
bucket through a signed link of 10 minutes (file-t344), and a file in memory, or in a bucket
without links (`bucket.hasLinks`), from a temp file in `tempDir` that is removed after the check
(file-t345). A bucket without links therefore needs room in `tempDir` for the largest video.

## Through a file hook

With `.hook('main')` every finished file becomes a `newly` file of the file service behind the
hook: with a target the bytes go to the bucket first and `save` is told where (`location`), without
one the temp file or the buffer is streamed into `save`. The upload's id is the `idempotencyKey`,
so a repeat of the last chunk after a failed handler gets the same file. The handler finds the
`FileLookup` in `file.lookup`; a handler that returns nothing answers it (200). A record that keeps the
file sends its id (`FileRef`), and its repository claims it (`@FileRelation` of
`@leyyo/entity`). Without a hook nothing changes, and there is no `FileLookup`.

```ts
AcmeFileHook.create().attach(); // the SDK of the file service
ChunkedRecords.create().configure({ store: 'main' }).attach();
ChunkedUploader.create().target('frames').hook('main').attach();
```

## What happens when

- A chunk at a wrong offset: 409; the client asks with `HEAD` and goes on.
- The same last chunk again (a lost answer): answered again, never written twice (file-t8). After the
  completion it gets the completion's answer as it was: its status (200 or 204), `Upload-Offset`
  and the handler's body (a `FileLookup` with a file hook), for `doneKeepMs` (1 hour). The body is
  kept as JSON with the finished upload, at most `CHUNKED_ANSWER_MAX_BYTES` (64 KiB); a larger
  body, one with no JSON form (bytes, a stream) or a route with `shouldKeepAnswer: false` keeps
  none, and the repeat answers 204 with `Upload-Offset`. Headers the handler set itself (a cookie)
  are never kept (file-t166). A route whose answer holds a credential that must live in one place only (a
  long-lived signed link, a token) sets `shouldKeepAnswer: false`.
- The same last chunk while the upload is being completed: 423. Another chunk after the
  completion: 409. The completion holds its claim for `completionLeaseMs` and renews it (at most
  every third of the lease) while the assembly makes progress, and on a timer while the save of the
  file hook and the handler run, so a completion longer than the lease keeps its upload: no retry,
  `HEAD` or termination takes it over meanwhile (file-t227); a completion whose claim was lost stops
  with 423 (file-t219).
- Two calls with the last chunk at once: one completes, the other gets 423.
- Content that breaks the rules: the file and the upload are removed, 422.
- A handler that fails: the file is removed while the claim is still held, then the upload is
  given back, so a retry that claims it never loses its object (file-t223); the client's retry of the
  last chunk completes it again, and so does a `HEAD`: an upload whose every byte arrived but whose
  completion failed (a 504 of the last chunk) is completed by the next `HEAD` before it answers, so
  a full `Upload-Offset` always means the file exists (file-t216). An empty `PATCH` at the length
  completes it too. With native parts the object stays and the retry takes it (see
  "Native parts").
- More than `maxActivePerCaller` uploads of one caller: 429. An anonymous caller counts by the
  address of the connection (`peer` of the core's `CallRequest`), never by `X-Forwarded-For` (file-t52). Creations
  at once never pass the limit (file-t252): a pod takes those of one caller one by one, and each
  counts again after its write, removing it and its parts when it went past; two creations of
  other pods at the same moment may both get 429 then, and the client tries again.
- Another caller, an expired, terminated or unknown upload, or the address on another route: 404.
- A bucket whose `put` fails (one never connected: 503): the last `PATCH` answers its error
  (file-t66). The wait for the `put` to take the bytes is bounded by `completionLeaseMs`: a `put`
  that stops reading fails the `PATCH` instead of holding it (file-t165), and so does one that
  also ignores the end of its body: the wait for it to settle has the same bound (file-t172). All
  four answer 504 (`ChunkedUploadStalledError`; file-t165, file-t172, file-t192, file-t193).
- Chunks that do not add up to the length, in any form (`buffer`, `path`, `bucket`, native
  parts): 409 (`ChunkedUploadCorruptError`); the temp file or the object is removed with the
  upload (file-t220).
- A chunk is read from the request's `rawBody` first, else its body as bytes or text.

## The stored type

The type a file is stored with is the type its content shows, never the client's word alone
(`fileProber.storedType` of `@leyyo/file-probe`; file-t155). With `as: 'bucket'` the first 512 KiB are read
before the put starts, so the object is put with the detected type (a PNG declared as
`application/octet-stream` is stored as `image/png`); native parts start with the declared type,
checked at the completion. A declared type (`filetype`, else `type`) that the content contradicts
is refused in every form: 422 `FileTypeMismatchError`, and the upload and its object are removed
(an HTML page declared as `image/png`, a "PNG" without PNG bytes, `text/html` that nothing
confirms). The file hook saves the stored type; `file.mediaType` stays the detected type.

A repeat of the last chunk, before or after the completion, finds the upload as every call does:
another caller than its owner gets 404.

The errors are `ChunkedUploadNotFoundError`, `UploadOffsetMismatchError`, `UploadOffsetInvalidError`,
`ChunkedUploadBusyError`, `ChunkTooLargeError`, `ChunkedUploadTooLargeError`, `ChunkPastLengthError`,
`ChunkMediaTypeError`, `TusVersionUnsupportedError`, `UploadLengthInvalidError`,
`UploadMetadataInvalidError` and `ChunkedUploadLimitError` (and `FileTypeMismatchError` of
`@leyyo/file-probe`), with their texts in
`src/assets/i18n/en.json`.

## For the browser

A front end on another origin lets the CORS of the server expose `Location`, `Upload-Offset`,
`Upload-Length`, `Upload-Expires` and `Tus-Resumable`, and allow `Tus-Resumable`, `Upload-Length`,
`Upload-Offset` and `Upload-Metadata`. Without `chunkSize` tus-js-client sends the whole file in
one `PATCH`, which the route refuses (413).

## The chunk stores

`chunkStores` holds the stores by name: `attach(name, store, { memory? })`, `attachMemory(name?)`,
`get(name?)`, `find(name?)`, `names`. Without an attached `main`, `get()` makes a memory one, so an
uploader runs in development and tests with no setup. A memory store keeps the uploads of one
process: a chunk that reaches another pod is a 404 and a restart loses every upload. In
`development` and `test` it is a developer warning (`leyyo.file.chunked.memory`); elsewhere the
uploader on it refuses to open (`leyyo.file.chunked.memory-refused`, file-t217) unless a reason is
given, `chunkStores.attachMemory(name, { memory: { reason } })` or `FILE_CHUNKED_MEMORY_REASON`
(file-t237). An uploader that is never opened is checked the same way when it first reaches for
its store (file-t271); either way a store is checked and logged once. A single pod without a database keeps its uploads across restarts in a folder
instead: `ChunkedFiles.create().configure({ folder }).attach()` of `@leyyo/file-chunked-files`.
A name taken is `leyyo.file.chunked.store-name-taken`, a name never attached
`leyyo.file.chunked.store-unknown`.

## Testing

The memory store (`chunkStores.attachMemory()`, or the memory `main` made by itself) runs the
tests; `memoryChunkStore()` of `@leyyo/file-chunked/testing` is the store alone, for the suite of
the store. The shared
suite `chunkedUploadSuite(label, { server, uploader })` (`@leyyo/file-testing`) runs
the protocol over real HTTP against any store and target; on a target with multipart uploads (the
memory bucket of `@leyyo/bucket/testing`) it runs the native parts too. `chunkStoreSuite(label, {
store })` checks the calls of a store for native parts.
