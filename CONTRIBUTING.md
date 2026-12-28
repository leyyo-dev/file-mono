# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and version
on their own; the root `workspaces` field lists them in build order. The developer tools (bump,
commit, publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`);
nothing a CI runs needs it.

## Dependencies

- `@leyyo/core`, `@leyyo/server`, `@leyyo/common-http`, `@leyyo/bucket`, `@leyyo/entity` and
  `@leyyo/record` come from the registry; they are peer dependencies of the packages that
  use them, and dev dependencies for their own tests. The packages of this repository are linked
  with `"*"`.
- `@leyyo/file-chunked-records` keeps the chunked uploads on the system record layer of
  leyyo/entity-mono (namespace `file`, tables `leyyo_file_*`); no package here has a SQL or
  document driver of its own. `@leyyo/file-chunked-files` keeps them in a folder (`node:fs`
  only), for a service without a database.
- `@leyyo/file` in `workspaces/base` is the base of the repository (the leyyo `mon.3.11` rule):
  the file hook. `@leyyo/file-types` holds types only, front-end safe (no runtime code, no
  `packageGuard`, neither Node.js nor DOM types), with FQNs under `leyyo.file` recorded in
  `src/assets/leyyo/types.json` by `leyyo extract -w types`; its only peer is `@leyyo/entity-types`
  (`BaseRef`, `DisplayLookup`, `LookupWrap`). `@leyyo/file-chunked` takes `@leyyo/file` as an optional peer,
  loaded when an uploader has `.hook(...)`.
- `@leyyo/file-download` takes `@leyyo/bucket` and `@leyyo/file-probe` as optional peers (bucket
  keys, `checkContent`), loaded when a route needs them; `@leyyo/file-xlsx` builds on its
  `zipWriter` and `ExportFormat` and stays a workspace of its own, so a CSV export installs
  nothing more. `@leyyo/file-direct` needs `@leyyo/bucket`, `@leyyo/file` and `@leyyo/file-probe`.
  None of them has a dependency outside leyyo: the zip and the workbook are written here.
- The downloads need `@leyyo/server` 2.0.42 (bytes answered as a stream: a route with its own
  media type returning an async iterable) and `@leyyo/core` 2.0.108 (the `Uint8Array` items of an
  `answers-result` route passed through); the direct uploads need `@leyyo/bucket` 2.0.21
  (`contentLengthBytes`, `canBindSize`). The native parts of `@leyyo/file-chunked` need
  `@leyyo/bucket` 2.0.50 (`putPart` keeps no reference to its bytes, so a part buffer is reused);
  `@leyyo/file` and `@leyyo/file-chunked` need `@leyyo/core` 2.0.269 (`createAttachWatch`: what
  is attached after their host's hook is opened as it is attached).
- `@leyyo/entity` (leyyo/entity-mono) never imports `@leyyo/file`: it finds `fileHooks` on
  `globalThis` (`Symbol.for('@leyyo/file/hooks')`, `FILE_HOOKS_KEY`) and calls a hook by its shape,
  so the key and the shape of `lookups`, `claim` and `release` change together in both repositories.
- Inside this repository packages resolve to their source through the `@leyyo/file-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (`leyyo.file.chunked` for `@leyyo/file-chunked`), never typed by hand:
`@ErrorDef(FQN, { ... })` adds the class name, `FQN.of('X')` names anything else. The validators
of `@leyyo/file-upload` and the keys of `@leyyo/file-probe` keep their `leyyo.bucket.*` names
from leyyo/bucket-mono, where they were made.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[file-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- The tests of `@leyyo/file-upload` and `@leyyo/file-probe` keep the `bucket-t…` ids they had in
  leyyo/bucket-mono; numbers never change.
- `describe`/`test` are imported from `vitest`; assertions use `node:assert`.
- Every store of chunked uploads runs `chunkedUploadSuite` of `@leyyo/file-testing`;
  the test file attaches the HTTP server and the uploaders (only the application attaches).
- Servers of the leyyo catalog run when their keys are set: `SQL_POSTGRES_*` (ly-postgres),
  `SQL_MYSQL_*` (ly-mysql), `DOCUMENT_MONGODB_*` (ly-mongo) and `DOCUMENT_COUCHBASE_*`
  (ly-couchbase) for the records store, `BUCKET_MINIO_*` (ly-minio) for a target bucket.
  Such a suite names what it runs against with `vitestKit.useRealRun(...)` of `@leyyo/test`; a
  full run with the server keys and `LEYYO_REAL_RUNS=1` (`LEYYO_REAL_RUNS=1 npm test`) records it
  in `docs/real-runs.json`. Never record with a filter (`-t`, one file), never write a line by
  hand.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- `npm run test:dist` runs the tests on the built packages (after `npm run build`);
  `LEYYO_TEST_MODE` is `dist` then, `source` otherwise (`vitest.shared.ts`). What a package exports
  is imported by its name, never from `../src/...`; a test reaches an internal through the public
  API where it can (the files and records chunk stores through `ChunkedFiles` and `ChunkedRecords`:
  `filesStoreOf`, `recordsStoreOf` of their `test/` folders). A test that needs an internal module
  itself (the assembler, the part cutter, the tus headers of `@leyyo/file-chunked`) is a test of
  the sources only: it is skipped under `dist` (`test.skipIf(IS_DIST)` /
  `describe.skipIf(IS_DIST)`) and loads the module with `await import(...)` in a `beforeAll` or in
  the test, never with a static import, which would register the package's classes a second time
  beside the built copy (`FQN "…" is already used`) (2026-12-23).

## Benches

- A bench (`bench/*.bench.ts`, `vitest bench --run`, the leyyo `tst.3` rule) is not a test: it is
  typed and linted, never part of `npm run check`, and calls no `$test` method. `npm run bench`
  at the root runs them all, in a workspace its own.
- `workspaces/chunked-files/bench/upload.bench.ts` measures a chunked upload end to end (file-236):
  the built packages (`npm run build` first) as an application in a process of its own
  (`bench/fixtures/serve.ts`, bundled below `node_modules/.cache`), so the processor time is the
  server's alone, every thread of it. A change of the path of a chunk (`uploadFlow._write`,
  `directParts`, `partCutter`, `appendStream`, `appendPart` and `read` of a store) is measured with it before and after, back
  to back, several times: other work on the machine moves a run by 10 %.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
