<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██                                            ░██
   ░██      ░██                                            ░██
░████████░██░██ ░███████        ░████████ ░██░████░███████ ░████████  ░███████
   ░██   ░██░██░██    ░██░██████░██    ░██░███   ░██    ░██░██    ░██░██    ░██
   ░██   ░██░██░█████████       ░██    ░██░██    ░██    ░██░██    ░██░█████████
   ░██   ░██░██░██              ░███   ░██░██    ░██    ░██░███   ░██░██
   ░██   ░██░██ ░███████        ░██░█████ ░██     ░███████ ░██░█████  ░███████
                                ░██
                                ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 upload
🟩 probe
🟩 magic-bytes
🟩 file-type
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-probe

Reads what a file is from its content, never from what the client declares (bucket-t248): the media type from
its magic bytes, the size of an image from its header and the duration of a video with ffprobe.
Its result, a `FileProbe` of `@leyyo/file-upload`, is checked by the validators of that package.

```ts
import { parseInput } from '@leyyo/core';
import { fileProber } from '@leyyo/file-probe';

const head = firstBytes(upload, fileProber.headBytes); // 512 KiB
const probe = await fileProber.probe(head, sizeBytes); // { mediaType, sizeBytes, width?, height? }
parseInput(probe, AvatarContent); // the validators of @leyyo/file-upload

const video = await fileProber.video(shortLivedLink, { ffprobePath: '/usr/bin/ffprobe' });
```

| Call                             | Gives                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `mediaType(head)`                | the type from the magic bytes (`file-type`); an SVG, which has none, from its start; else `application/octet-stream` |
| `imageSize(head)`                | `{ width, height }` from the header (`image-size`, no native library); `{}` for other content                        |
| `probe(head, n)`                 | the media type and, for an image, its size                                                                           |
| `storedType(declared, detected)` | the type a file is stored with; `FileTypeMismatchError` (422) when the content contradicts the declared type         |
| `sniff(head, declared)`          | `{ detected, isMatch }`: whether the content fits the declared type, by the rule of `storedType`, without throwing   |
| `video(source)`                  | `{ durationSeconds, width, height }` from ffprobe, read from a path or an address; `{}` when it cannot read it       |

## Checking a file against a class

`fileProber.check(Class, source)` reads only what the rules of the class need, then runs them
(`parseInput`):

```ts
import { IsVirusFree } from '@leyyo/scanner';

class SafeAvatar {
  @Field('string')
  @MediaTypeIn({ allow: ['image/png', 'image/jpeg'] })
  mediaType!: string;
  @Field('number')
  @Max(5_000_000)
  sizeBytes!: number;
  @Field('number')
  @Min(128)
  width!: number;
  @Field('number')
  height!: number;
  @Field('unknown')
  @IsVirusFree()
  scan!: ScanResult; // asks for a virus scan
}

const avatar = await fileProber.check<SafeAvatar>(SafeAvatar, {
  head, // the first fileProber.headBytes
  sizeBytes,
  content: () => bucket.read(key), // the whole content, for the scan
});
```

| The class has                 | `check` reads                                             | `source` needs                  |
| ----------------------------- | --------------------------------------------------------- | ------------------------------- |
| any field                     | the media type (magic bytes), an image's size (header)    | `head`                          |
| `durationSeconds`             | the duration of a video or an audio file (ffprobe)        | `location` (text or a function) |
| a field with `@IsVirusFree()` | a scan by `scanners` of `@leyyo/scanner`, into that field | `content` or `object`           |

- `@leyyo/scanner` is an optional peer, loaded only when a class asks for a scan; `options.scanner`
  gives another scanner. A class that asks for something the source cannot give is a developer
  error, never a file that passes unchecked: `leyyo.file.probe.probe-content-missing` (no `content`),
  `leyyo.file.probe.probe-location-missing` (no `location`), `leyyo.file.probe.scanner-missing`
  (`@leyyo/scanner` is not installed and no `options.scanner`), and from `@leyyo/scanner` itself
  `leyyo.scanner.none-attached` (installed, but no scanner attached) (bucket-t256, bucket-t257). `@IsVirusFree` also fails a
  missing result.
- Without `content`, a scan asks for the verdict of the stored object (`object: { bucket, key,
version? }`) with `scanObject`: for a scanning service of a cloud (`@leyyo/scanner-aws`,
  `@leyyo/scanner-azure`) that scanned the object in its own storage. `options.scanWait`
  (`{ waitMs, pollMs }`) waits for its verdict; one still `pending` fails `@IsVirusFree`. A scanner
  given in `options.scanner` without `scanObject` is `leyyo.file.probe.scanner-objects-unsupported`.
- `content` is the bytes, a function giving them (`() => bucket.read(key)`), or a function opening
  a stream of them (`() => createReadStream(path)`); a stream is read once, by one scanner.
- A scan waits for the scanner inside the call: fine for small files; large ones are scanned after
  the upload, in a job of the application.

## Notes

- The type is never taken from the name or the declared type: a `.png` that is an HTML page is
  `application/octet-stream` or what its bytes say, and `@MediaTypeIn` refuses it (bucket-t248, bucket-t253).
- The stored type (`storedType`, used by `@leyyo/file-chunked` and `@leyyo/file-direct`): when the
  content has magic bytes, their type, which the declared type must name (aliases such as
  `image/jpg` and `audio/mp3` count as their type; no declaration and `application/octet-stream`
  accept anything); when it has none, the declared type, unless that type has magic bytes the
  content lacks (a "PNG" that is text) or is one a browser runs (HTML, XHTML, SVG, XML, XSL,
  JavaScript). Anything else is refused with `FileTypeMismatchError` (422, `{ declared, detected }`):
  a mismatch is never stored, and never stored under the detected type either, so what the
  client named is always what the bucket holds (file-t150, file-t152).
- The start of an SVG is found by a scan that never steps back (the byte order mark, processing
  instructions, comments, white space and an SVG doctype, then `<svg`), over at most the first
  4096 bytes: linear in its input, whatever the file holds (the former regular expression
  backtracked exponentially on about 300 bytes of empty comments) (file-t149).
- ffprobe is not installed by the package: the image of the application brings it. A missing
  command is the developer error `leyyo.file.probe.ffprobe-missing`; the source (which may be a
  signed address) is never put into an error or a log (file-t171).
- **Behaviour change (2026-12-24):** ffprobe takes a file only for a container that holds its media
  (`-format_whitelist`: MP4/MOV, Matroska/WebM, AVI, MPEG, FLV, ASF, MXF, Ogg and the audio files), and
  opens only a path or `http(s)` (`-protocol_whitelist`). A playlist or a manifest (HLS, DASH,
  concat) is not read (`{}`): ffprobe opened the addresses it names, so an uploaded one made the
  server send requests inside its own network (file-t313). The source goes after `-i`, so a name that
  starts with `-` is no option, and at most `max(4, processors)` ffprobe processes run at once
  (file-t312).
- **Behaviour change (2026-12-24):** a file ffprobe did not read within `timeoutMs` is
  `FileProbeTimeoutError` (504), no longer `{}`: without a duration it passed the rules of an
  optional `durationSeconds` (file-t311). A file ffprobe cannot read at all is still `{}`, so keep
  `durationSeconds` required where the duration must hold.
- **Behaviour change (2026-12-24):** the old Office files (`.xls`, `.doc`, `.ppt`, `.msg`, ...) are
  stored under their declared type: their magic bytes name only the container (`application/x-cfb`),
  so they were refused before. A field rule on `mediaType` still sees `application/x-cfb`. AVI,
  Matroska, FLAC, AIFF, AAC, MIDI, BMP and bzip2 are known under the names browsers declare too (file-t331).
- `signal` of the options (the signal of the running call by default) ends ffprobe, or the wait for its
  turn, when the caller goes (file-t330).
- The tests on real media (`test/fixtures`: a 2-second H.264 clip and an AAC tone) run when
  `ffprobe` is on the `PATH` and are skipped otherwise.
- The calls are asynchronous, so they run before the input pipeline, never inside a validator.
- Importing the package keeps `fileProber` on `globalThis` under `FILE_PROBER_KEY`
  (`'@leyyo/file-probe/prober'`) (file-t230). The HTTP server of `@leyyo/server`, which never
  depends on this package, finds it there and checks the content of every file of an
  `@Upload({ types })` field with `sniff`: a program sent as `image/png` is refused with
  `UploadTypeError` (422) (file-t229). Without the import the server checks only the declared
  type and warns of each such route once at start (`leyyo.http.upload.content.unchecked`).
