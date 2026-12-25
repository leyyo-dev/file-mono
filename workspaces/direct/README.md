<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██                        ░██░██                             ░██
   ░██      ░██                        ░██                                ░██
░████████░██░██ ░███████         ░████████░██░██░████░███████  ░███████░████████
   ░██   ░██░██░██    ░██░██████░██    ░██░██░███   ░██    ░██░██    ░██  ░██
   ░██   ░██░██░█████████       ░██    ░██░██░██    ░█████████░██         ░██
   ░██   ░██░██░██              ░██   ░███░██░██    ░██       ░██    ░██  ░██
   ░██   ░██░██ ░███████         ░█████░██░██░██     ░███████  ░███████    ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 upload
🟩 presigned
🟩 direct
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-direct

Uploads straight to the bucket on routes of `@leyyo/server`: the service hands out a signed
`put` link of `@leyyo/bucket` and takes the object at the end, so a large file never passes
through it (file-t98, file-t102).

```ts
import { DirectUpload, type DirectFile } from '@leyyo/file-direct';

@Controller({ path: '/videos' })
class VideoController {
  @DirectUpload({
    bucket: 'media',
    hook: 'main',
    maxSizeBytes: 2_147_483_648,
    rules: { declared: VideoStart, content: VideoContent },
  })
  @Output('unknown')
  uploaded(file: DirectFile): Promise<void> {
    // file.lookup: the newly file of the file service; nothing returned answers it.
    return Promise.resolve();
  }
}
```

1. `POST /videos` with `{ name, mediaType, sizeBytes }` (`DirectUploadRequest` of
   `@leyyo/file-types`): checked (400 for a malformed body, 413 over `maxSizeBytes`, 422 by
   `rules.declared`), then answered 201 with `{ uploadId, url, method: 'PUT', headers, expiresAt }`
   (`DirectUploadLink`). The link binds the media type and, where the driver can
   (`canBindSize`), the declared size exactly (`contentLengthBytes` of `signUrl`).
2. The client sends the bytes with the headers of the link as they are:
   `fetch(link.url, { method: 'PUT', headers: link.headers, body })`. `headers` holds what the
   driver needs, so a client never knows which storage it talks to: `Content-Type` always (file-t98),
   `x-goog-content-length-range: n,n` on GCS, `x-ms-blob-type: BlockBlob` on Azure.
3. `POST /videos/{uploadId}/complete`: the sent object is first copied to a key of this call
   that no link can write; every check reads that copy: its size and the declared rules again (on
   the media type the link bound), the type its content shows against the bound type
   (`fileProber.storedType` of `@leyyo/file-probe`: HTML sent under a link bound to `image/png` is
   422 `FileTypeMismatchError`), the content rules through `fileProber.check`; a refusal deletes
   the object. Then the checked copy is moved under its key (`keyOf`, `files/{id}` by default,
   never overwriting a file there: a key that already holds another file is 409
   `DirectUploadKeyTakenError`, file-t170), saved through the file hook with the stored type (with
   `location`, the bucket and the key; the content stream is opened only if the service reads it)
   and handed to the handler. Bytes the link writes while the checks run never reach the key (file-t154).

| Option           | Default      | What it does                                                      |
| ---------------- | ------------ | ----------------------------------------------------------------- |
| `path`           | `''`         | `POST <path>` and `POST <path>/:uploadId/complete`                |
| `bucket`         | `main`       | the bucket; it must sign links (`hasLinks`), checked at the start |
| `hook`           | none         | the file hook the files are saved through                         |
| `maxSizeBytes`   | 1 GiB        | the largest file, declared and sent                               |
| `rules`          | none         | `declared` and `content` classes, as `@ChunkedUpload` takes them  |
| `linkTtlSeconds` | 900          | how long a link works                                             |
| `incomingPrefix` | `incoming/`  | where sent objects wait for the completion                        |
| `keyOf`          | `files/{id}` | the key of the finished file; the same for the same upload        |
| `owner`          | the `sub`    | who the caller is; only they complete what they signed            |
| `ruleId`         | none         | passed to `save` of the hook                                      |
| `probe`          | `{}`         | options of `fileProber.check` (a scanner, ffprobe)                |

- Nothing is kept between the two calls. The upload id is a random id (192 bits) and the name;
  the waiting object's key is `{incomingPrefix}{hash of the owner}/{id}`, so another caller's
  completion finds nothing (404). The move leaves a marker beside the sent object
  (`{incomingPrefix}{hash of the owner}/{id}.done`); a completion repeated after a lost answer
  needs it in the caller's own folder, then finds the file under its key and gets the same lookup
  (the id is the idempotency key of `save`). Another caller who knows the id gets 404, whatever
  `keyOf` gives. The repeat works while the marker lives (the lifecycle rule below, a day).
- Give the bucket a lifecycle rule that removes objects under `incoming/` after a day: uploads
  never completed, the markers of the moves and a checked copy left by a crash stay there.
- The size: S3 and its vendors (MinIO, R2, ...), GCS and the file-system and SFTP buckets bind the
  declared size into the link, so the storage refuses a body of another size. Azure cannot (a SAS
  signs no request header; `canBindSize` is `false`): there the link binds neither the size nor
  the media type, and the completion refuses and deletes an object over `maxSizeBytes` or against
  the declared rules, as on every driver.
- `DirectUploadHost` checks at the start that every route's bucket signs links and its hook is
  attached; a test calls `directUploads.check()`. A route of a class loaded after the start (a
  `@Lazy()` controller) is checked at its first call, which fails with the same developer error
  until the setup is right (file-t282).

**Behaviour change (2026-12-24):** a completed upload id stands for one name and one key: they are
written into the marker of the move, and a repeated completion whose id carries another name is 404
(file-t329). Before, the caller could complete an upload as `a.png` and repeat it as `x.html`: the
hook and the handler got a name no rule had checked, and a `keyOf` made of the name pointed at another
file. A repeat of an upload completed by an older version (its marker is empty) is 404 too.

**Behaviour change (2026-12-24):** two completions of one upload at the same moment both give the file
(file-t335). Before, the second deleted the marker of the first and answered 409, and every repeat was
404 although the file was stored. The marker is created only when there is none, and only the call that
wrote it deletes it, when a file with other bytes took the key meanwhile (`DirectUploadKeyTakenError`,
file-t336). The save of the hook and the handler run for each completion, as for a repeat: both get
the same id.

**Behaviour change (2026-12-24):** with a `keyOf` that gives several uploads one key, an upload never
gets the file of another (file-t337). Before, a marker left by a failed copy was enough: once another
caller's upload took the key, the repeat of the first deleted its own object and was answered the
other's file. The marker now holds the entity tag of the file the move made, and the file under the key
must have it; without a tag the bytes are compared (SHA-256) while the sent object is there. Another
file is `DirectUploadKeyTakenError` (409), and the sent object stays, so the completion can be repeated
once the key is free. A marker without a tag and without the sent object (an older version) is 404
(file-t338), and so is every repeat on a storage that gives no tags at all (file-t339). A storage that gives the tag only with the file is asked for it, and the bytes are compared with the checked copy first (file-t340). On Azure and GCS a change of the metadata changes the tag too: a repeat after one is 409.

## Errors

| Class                       | Status | When                                                                           |
| --------------------------- | ------ | ------------------------------------------------------------------------------ |
| `DirectUploadInvalidError`  | 400    | a field of the declaration is missing or of another kind                       |
| `DirectUploadTooLargeError` | 413    | over `maxSizeBytes`, declared or sent                                          |
| `DirectUploadNotFoundError` | 404    | an id never signed, not sent yet, or of another caller                         |
| `DirectUploadKeyTakenError` | 409    | the key (`keyOf`) already holds another file, which stays as it is             |
| `FileTypeMismatchError`     | 422    | the content contradicts the media type the link bound (of `@leyyo/file-probe`) |

Developer errors: `leyyo.file.direct.invalid-option`, `leyyo.file.direct.no-links`.
