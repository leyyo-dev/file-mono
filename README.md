<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██
   ░██      ░██
░████████░██░██ ░███████        ░█████████████  ░███████ ░████████  ░███████
   ░██   ░██░██░██    ░██░██████░██   ░██   ░██░██    ░██░██    ░██░██    ░██
   ░██   ░██░██░█████████       ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
   ░██   ░██░██░██              ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
   ░██   ░██░██ ░███████        ░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

_Components for resumable file uploads, validation, and content inspection._

# @leyyo/file-mono

File flows of the Leyyo platform over HTTP: chunked, resumable uploads (tus), upload validators,
the content probe, and the file hook to the file service that keeps the files.

Workspaces (each versions on its own):

| Workspace                                                                                      | Package                                                                                    | What it is                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [types](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/types)                     | [`@leyyo/file-types`](https://www.npmjs.com/package/@leyyo/file-types)                     | the file types shared with front ends: `FileRef` (what an entity keeps), `FileLookup` (what reads and uploads give) and `FileWrap` (`x-js-component`).                                                                                                                                            |
| [base](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/base)                       | [`@leyyo/file`](https://www.npmjs.com/package/@leyyo/file)                                 | the file hook: the port an outside file service implements and its SDK attaches, which Leyyo calls to save, claim, release and read files; a memory hook under `/testing` (`x-be-component`).                                                                                                     |
| [upload](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/upload)                   | [`@leyyo/file-upload`](https://www.npmjs.com/package/@leyyo/file-upload)                   | validators of uploaded files: file names, allowed and banned media types, image sizes (`x-be-component`).                                                                                                                                                                                         |
| [probe](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/probe)                     | [`@leyyo/file-probe`](https://www.npmjs.com/package/@leyyo/file-probe)                     | what a file is from its content: the media type from its magic bytes, an image's size, a video's duration (`x-be-component`).                                                                                                                                                                     |
| [chunked](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/chunked)                 | [`@leyyo/file-chunked`](https://www.npmjs.com/package/@leyyo/file-chunked)                 | `@ChunkedUpload`: chunked, resumable uploads by the tus protocol 1.0 on routes of `@leyyo/server`, with a memory store under `/testing` (`x-be-component`).                                                                                                                                       |
| [testing](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/testing)                 | [`@leyyo/file-testing`](https://www.npmjs.com/package/@leyyo/file-testing)                 | the shared tests of the stores of chunked uploads on Vitest, a dev dependency of tests only (`x-be-component`).                                                                                                                                                                                   |
| [chunked-records](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/chunked-records) | [`@leyyo/file-chunked-records`](https://www.npmjs.com/package/@leyyo/file-chunked-records) | the store of chunked uploads on the system records of `@leyyo/record`, on any record store: PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Couchbase, Cosmos DB, Firestore, DynamoDB (`x-be-component`). It replaced `@leyyo/file-chunked-sql` and `@leyyo/file-chunked-document` on 2026-12-02. |
| [chunked-files](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/chunked-files)     | [`@leyyo/file-chunked-files`](https://www.npmjs.com/package/@leyyo/file-chunked-files)     | the store of chunked uploads on the file system, a folder per upload, durable across restarts and kills, for a service without a database; pods share it only on a shared volume (`x-be-component`).                                                                                              |
| [download](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/download)               | [`@leyyo/file-download`](https://www.npmjs.com/package/@leyyo/file-download)               | `@FileDownload` (a file of the hook or a bucket key, streamed with ranges, entity tags and a safe name; several as one zip), `@FileExport` (CSV) and the streaming `zipWriter` (`x-be-component`).                                                                                                |
| [xlsx](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/xlsx)                       | [`@leyyo/file-xlsx`](https://www.npmjs.com/package/@leyyo/file-xlsx)                       | `XlsxFormat` for `@FileExport`, a SpreadsheetML workbook written row by row, no dependency (`x-be-component`).                                                                                                                                                                                    |
| [direct](https://github.com/leyyo-dev/file-mono/tree/main/workspaces/direct)                   | [`@leyyo/file-direct`](https://www.npmjs.com/package/@leyyo/file-direct)                   | `@DirectUpload`: a signed `put` link of the bucket and the completion that checks the object and saves it through the file hook (`x-be-component`).                                                                                                                                               |

`@leyyo/file-upload` and `@leyyo/file-probe` came from leyyo/bucket-mono (`@leyyo/bucket-upload`,
`@leyyo/bucket-probe`) on 2026-11-26; their tests keep their `bucket-t…` ids and their use case
`bucket-u260`, since numbers never change.

The design is `docs/design.md`, the use cases `docs/use-cases.md`.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
