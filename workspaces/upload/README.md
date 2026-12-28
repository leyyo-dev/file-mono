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

                    ░██                          ░██
                    ░██                          ░██
░██    ░██░████████ ░██ ░███████  ░██████  ░████████
░██    ░██░██    ░██░██░██    ░██      ░██░██    ░██
░██    ░██░██    ░██░██░██    ░██ ░███████░██    ░██
░██   ░███░███   ░██░██░██    ░██░██   ░██░██   ░███
 ░█████░██░██░█████ ░██ ░███████  ░█████░██░█████░██
          ░██
          ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 file
🟩 upload
🟩 validator
🟩 media-type
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/file-upload

Validators of uploaded files: the file name, the allowed and banned media types and the size of an
image. They check plain values, so the same rules run twice: on what the client declares when an
upload starts (no byte sent yet), and on what `@leyyo/file-probe` reads from the content when it
ends.

```ts
import { Field } from '@leyyo/core';
import { Max } from '@leyyo/rule-validator';
import { ImageDimensions, IsFileName, MediaTypeIn } from '@leyyo/file-upload';

class StartAvatarUpload {
  @Field('string')
  @IsFileName()
  name!: string;
  @Field('string')
  @MediaTypeIn({ allow: ['image/*'], ban: ['image/svg+xml'] })
  mediaType!: string;
  @Field('number')
  @Max(5_000_000)
  sizeBytes!: number;
}

@ImageDimensions({ minWidth: 128, maxWidth: 4096, ratio: 1 })
class AvatarContent {
  @Field('string')
  @MediaTypeIn({ allow: ['image/png', 'image/jpeg', 'image/webp'] })
  mediaType!: string;
  @Field('number')
  @Max(5_000_000)
  sizeBytes!: number;
  @Field('number')
  width!: number;
  @Field('number')
  height!: number;
}
```

| Validator          | Checks                                                                                                                                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@IsFileName()`    | a name every system can write: 1 to `maxLength` characters (code points, 255 by default) and at most 255 bytes, none of `/ \ < > : " ? *`, no pipe or control characters, no space or dot at the end, no Windows device name (`CON`, `nul.txt`) (bucket-t392); it gives its JSON Schema |
| `@MediaTypeIn()`   | `allow` and `ban` lists with wildcards (`image/*`, `*/*`); a banned type fails also when it is allowed; parameters and the case are ignored                                                                                                                                             |
| `@ImageDimensions` | on `{ width, height }` (a field or a class): `width`, `height`, their minimums and maximums, `maxPixels`, `ratio` with `ratioTolerance` (1%)                                                                                                                                            |

- Sizes and durations need no validator of their own: `@Min` and `@Max` of `@leyyo/rule-validator`
  on `sizeBytes` and `durationSeconds`.
- A limit of `@ImageDimensions` whose size is missing fails: content whose size could not be read
  never passes a rule that asks for one (bucket-t244).
- Wrong options fail where the decorator is made, as the developer error
  `leyyo.rule.invalid-option` (`rule`, `option`, `expected`).
- `mediaTypeMatcher` (`normalize`, `isMediaType`, `isPattern`, `matches`, `isAllowed`) is the
  matcher the validator uses, for code that checks lists itself.
- `FileProbe` is the shape both stages fill: `name`, `mediaType`, `sizeBytes`, `width`, `height`,
  `durationSeconds`.

The texts of the violations are in `src/assets/i18n/en.json` (root `leyyo.file.upload.error`, the
variants as `ImageDimensions#max-width`, ...).
