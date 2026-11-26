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

# @leyyo/file-mono

File flows of the Leyyo platform over HTTP: chunked, resumable uploads (tus), upload validators
and the content probe.

Workspaces (each versions on its own):

- `workspaces/upload`: `@leyyo/file-upload`, validators of uploaded files: file names, allowed and
  banned media types, image sizes (`x-be-component`).
- `workspaces/probe`: `@leyyo/file-probe`, what a file is from its content: the media type from
  its magic bytes, an image's size, a video's duration (`x-be-component`).
- `workspaces/chunked`: `@leyyo/file-chunked`, `@ChunkedUpload`: chunked, resumable uploads by the
  tus protocol 1.0 on routes of `@leyyo/server`, with a memory store and the shared suite under
  `/testing` (`x-be-component`).
- `workspaces/chunked-sql`: `@leyyo/file-chunked-sql`, the store of chunked uploads on a SQL
  connection of `@leyyo/sql` (`x-be-component`).

`@leyyo/file-upload` and `@leyyo/file-probe` came from leyyo/bucket-mono (`@leyyo/bucket-upload`,
`@leyyo/bucket-probe`) on 2026-11-26; their tests keep their `bucket-t…` ids and their use case
`bucket-u260`, since numbers never change.

The design is `docs/design.md`, the use cases `docs/use-cases.md`.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
