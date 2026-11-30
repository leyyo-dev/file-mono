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
through it.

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
   driver needs, so a client never knows which storage it talks to: `Content-Type` always,
   `x-goog-content-length-range: n,n` on GCS, `x-ms-blob-type: BlockBlob` on Azure.
3. `POST /videos/{uploadId}/complete`: the object's size and the declared rules again (on the
   media type the link bound), the content rules through `fileProber.check` of `@leyyo/file-probe`;
   a failure deletes the object. Then it is moved under its key (`keyOf`, `files/{id}` by
   default), saved through the file hook (with `location`, the bucket and the key; the content
   stream is opened only if the service reads it) and handed to the handler.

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
  completion finds nothing (404). A completion repeated after a lost answer finds the file under
  its key and gets the same lookup (the id is the idempotency key of `save`).
- Give the bucket a lifecycle rule that removes objects under `incoming/` after a day: uploads
  never completed are left there.
- The size: S3 and its vendors (MinIO, R2, ...), GCS and the file-system and SFTP buckets bind the
  declared size into the link, so the storage refuses a body of another size. Azure cannot (a SAS
  signs no request header; `canBindSize` is `false`): there the link binds neither the size nor
  the media type, and the completion refuses and deletes an object over `maxSizeBytes` or against
  the declared rules, as on every driver.
- `DirectUploadHost` checks at the start that every route's bucket signs links and its hook is
  attached; a test calls `directUploads.check()`.

## Errors

| Class                       | Status | When                                                     |
| --------------------------- | ------ | -------------------------------------------------------- |
| `DirectUploadInvalidError`  | 400    | a field of the declaration is missing or of another kind |
| `DirectUploadTooLargeError` | 413    | over `maxSizeBytes`, declared or sent                    |
| `DirectUploadNotFoundError` | 404    | an id never signed, not sent yet, or of another caller   |

Developer errors: `leyyo.file.direct.invalid-option`, `leyyo.file.direct.no-links`.
