<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
    ░████░██░██                 ░██
   ░██      ░██                 ░██
░████████░██░██ ░███████     ░████████░██    ░██░████████  ░███████  ░███████
   ░██   ░██░██░██    ░██░██████░██   ░██    ░██░██    ░██░██    ░██░██
   ░██   ░██░██░█████████       ░██   ░██    ░██░██    ░██░█████████ ░███████
   ░██   ░██░██░██              ░██   ░██   ░███░███   ░██░██              ░██
   ░██   ░██░██ ░███████         ░████ ░█████░██░██░█████  ░███████  ░███████
                                             ░██░██
                                       ░███████ ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 types
🟩 stable

🟦 typescript

🟥 x-js-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-types

File types of the Leyyo platform, for Node.js and front ends alike: types only, no runtime code.
The file service behind the file hook of `@leyyo/file` keeps the files; these are the shapes an
entity stores and a read or an upload gives.

| Type                 | What it is                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `FilePortion`        | a file as an entity keeps it: `{ id }` (`Portion` of `@leyyo/entity-types`)                             |
| `FilePair`           | a file as reads and uploads give it: `id`, `name`, `mimeType`, `sizeBytes`, `url`, `thumbUrl?` (`Pair`) |
| `FileWrap<E>`        | a file with the values of its use in one record: `{ pair: FilePair, custom?: E }` (`PairWrap`)          |
| `FilePortionWrap<E>` | the stored form of a wrapped file: `{ pair: FilePortion, custom?: E }`                                  |

```ts
import type { FilePair, FilePortion, FileWrap } from '@leyyo/file-types';

// A field of the file itself extends the pair; a field of its use goes into custom.
interface ImagePair extends FilePair {
  width: number;
}
interface BikeView {
  cover?: FilePair; // a read gives the pair; a write sends it back (or { id })
  manual?: FileWrap<{ caption: string }>;
}
const keep: FilePortion = { id: 'f1' };
```

- `url` of the pair is the link the service made (public, signed or behind its own checks); Leyyo
  never makes or keeps one.
- The FQNs are under `leyyo.file` (`leyyo.file.FilePair`), in `src/assets/leyyo/types.json`
  (`leyyo gen -w types`).
