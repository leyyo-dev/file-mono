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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 hook
🟩 storage
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file

The file hook: the port to the file service that keeps the files. Leyyo serves no file records of
its own; where a file lives, who may read it, its links, its owners and when a `newly` file nobody
claimed expires belong to the service. Its SDK extends `FileHook`, the application attaches it,
and Leyyo calls it: a chunked upload of `@leyyo/file-chunked` saves through it, an entity of
`@leyyo/entity` claims, releases and reads its files through it.

```ts
import {
  FileHook,
  FileHookSetup,
  fileHooks,
  type FileClaim,
  type FileContent,
  type FileLookup,
  type FileRelease,
  type FileSaveInput,
} from '@leyyo/file';

// The SDK of the file service.
export class AcmeFileHook extends FileHook {
  static create(name?: string): FileHookSetup<AcmeFileHook> {
    return new FileHookSetup(name, (n) => new AcmeFileHook(n));
  }
  lookups(ids: readonly string[]): Promise<FileLookup[]> {
    /* one call for many ids */
  }
  save(content: FileContent, input: FileSaveInput): Promise<FileLookup> {
    /* a newly file */
  }
  claim(input: FileClaim): Promise<void> {
    /* a record keeps the files */
  }
  release(input: FileRelease): Promise<void> {
    /* without files: all of the owner */
  }
  delete(ids: readonly string[]): Promise<void> {
    /* ... */
  }
}

// The application.
AcmeFileHook.create().attach(); // main
const hook = fileHooks.get();
if (hook.hasContent) {
  const bytes = await hook.content('f1', { startBytes: 0, endBytes: 1023 });
}
```

| Member                                       | What it does                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `lookups(ids)`, `lookup(id)`                 | the `FileLookup`s of files; a file the service lacks is left out                                        |
| `save(content, input)`                       | a new `newly` file of a stream; `name`, `mimeType`, `sizeBytes`, `ruleId`, `idempotencyKey`, `location` |
| `claim({ owner, files })`                    | a record keeps the files; `owner` is `{ urn, id }`                                                      |
| `release({ owner, files? })`                 | a record lets them go; without `files` every file of the owner                                          |
| `delete(ids)`                                | deletes the files                                                                                       |
| `info(id)`, `exists(id)` (`hasInfo`)         | optional: state (`newly`, `claimed`), version, owners                                                   |
| `content(id, range?)` (`hasContent`)         | optional: the bytes, for downloads through the service                                                  |
| `replace(id, content, input)` (`hasReplace`) | optional: new bytes under the id, at the `version` read                                                 |
| `open()`, `close()`                          | the lifecycle calls them (`FileHookHost`)                                                               |

- `fileHooks`: the pool by name, `main` by default (`get`, `find`, `list`; `await fileHooks.opened()` waits for
  one attached a moment ago while the application runs); a setup left without
  `.attach()` is attached at bootstrap. Names are kebab-case and unique.
- `FileHookHost` opens every hook at bootstrap and closes them at shutdown. A hook attached after
  that (inside a ready hook, or while the application runs) is opened as it is attached: inside
  the start a hook that cannot open stops the start (at verify); once the application runs its
  failure is logged as an error and never thrown into the `.attach()` that added it
  (`@leyyo/core` 2.0.269 or later).
- A flag is true when the hook overrides the method; an optional call the hook lacks is the
  developer error `leyyo.file.hook.unsupported`.
- Every call may come again: `claim`, `release` and `delete` are idempotent; `save` with the same
  `idempotencyKey` answers the same file.
- Not in the hook, as the service's own API: visibility and links, listing and filtering files,
  and the service's own chunked uploads.
- Errors an SDK may throw: `FileNotFoundError` (404), `FileVersionConflictError` (409).

## Media types and file names

One table of media types and extensions for every package of file-mono, and the names files
are sent under:

```ts
import { fileNames, mediaTypes } from '@leyyo/file';

mediaTypes.extensionOf('image/jpeg'); // 'jpg'
mediaTypes.typeOf('.PNG'); // 'image/png'
mediaTypes.isInlineSafe('image/svg+xml'); // false: only raster images and PDF

fileNames.of({ handler: 'Rapor', mediaType: 'application/pdf' }); // 'Rapor.pdf'
fileNames.of({ mediaType: 'text/csv' }); // 'orders-api-20261127-143005.csv' (UTC)
fileNames.clean('../../etc/passwd'); // 'passwd'
fileNames.unique('a.png', taken); // 'a.png', then 'a (2).png'
```

- `fileNames.of`: the first name given (the decorator's, the handler's, the lookup's) that is left
  after cleaning, else `{service basic-name}-{yyyyMMdd-HHmmss}.{ext}` in UTC; the service is the
  application's package name without its scope (`runtimeInfo`), `download` without one.
- Cleaning drops path parts, C0 and C1 controls, the bidirectional marks (`U+202E` makes
  `fdp.exe` look like `exe.pdf`) and leading dots, and cuts at 200 characters, the extension kept.
- The extension of the media type is added when the name has none or an unknown one, and put in
  place of one that belongs to another type; `application/octet-stream` keeps the name as it is.

## Testing

`FileHookMemory` of `@leyyo/file/testing`, for tests only: it keeps the files and every call
(`calls`), has every optional capability, deletes a file once its last owner released it, and
`expireNewly()` deletes the `newly` files as the service would.

```ts
import { FileHookMemory } from '@leyyo/file/testing';

const hook = FileHookMemory.create().attach();
```
