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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 testing
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-testing

The shared tests of the stores of chunked uploads, on Vitest: every store built on
`@leyyo/file-chunked` runs them from its own test file, over real HTTP with the tus protocol, so
all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/file-testing
```

```ts
import { chunkedUploadSuite } from '@leyyo/file-testing';

chunkedUploadSuite('sqlite', {
  store: async () => sqlChunkStore(db, { shouldCreateTables: true }) /* , ... */,
});
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/file-chunked/testing`.

## Exports

- `chunkedUploadSuite`: creation, chunks, resuming, wrong offsets, repeats, the limits, the rules, the owner, termination, expiry and the completion handed to the handler; once per store and target.

Types:

- `ChunkedSuiteSetup`: what the suite runs on: the test file attaches the HTTP server and the uploaders the suite asks for.
