import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, Field, fieldsOf, parseInput, ValidationError } from '@leyyo/core';
import {
  FILE_NAME_PATTERN,
  ImageDimensions,
  IsFileName,
  MediaTypeIn,
  mediaTypeMatcher,
} from '@leyyo/file-upload';

type FieldDecorator = (value: undefined, context: ClassFieldDecoratorContext) => void;

/** Runs one rule on one value through the input pipeline of leyyo/core. */
function run(rule: FieldDecorator, value: unknown): unknown {
  class Probe {
    @Field('unknown')
    @rule
    value: unknown;
  }
  return parseInput<Probe>({ value }, Probe).value;
}

/** The message of the violation of a validator, `undefined` when the value passes. */
function violation(rule: FieldDecorator, value: unknown): string | undefined {
  try {
    run(rule, value);
    return undefined;
  } catch (e) {
    if (e instanceof ValidationError) {
      return e.items[0]?.message;
    }
    throw e;
  }
}

/** The rule and the option a wrong option names; `undefined` when the options are fine. */
function wrongOption(
  make: () => unknown,
): { code: string; rule: unknown; option: unknown } | undefined {
  try {
    make();
    return undefined;
  } catch (e) {
    if (e instanceof DeveloperError) {
      return { code: e.code, rule: e.params['rule'], option: e.params['option'] };
    }
    throw e;
  }
}

describe('IsFileName', () => {
  test('[bucket-t231] passes plain names, Unicode ones and names with dots', () => {
    for (const name of [
      'a.pdf',
      'Rapor 2026 (son).docx',
      'çağrı.png',
      '.env',
      'a..b',
      '…',
      'console.log',
      'com10',
      ' a',
    ]) {
      assert.equal(violation(IsFileName(), name), undefined, name);
    }
  });

  test('[bucket-t232] fails path separators, control characters, . and .., empty names and other values', () => {
    const message =
      'Must be a file name of 1 to 255 characters, without / \\ < > : " | ? * and not ending with a space or a dot';
    for (const name of ['', '.', '..', '../a', 'a/b', 'a\\b', 'a\u0000b', 'a\nb', 'a\u007fb', 5]) {
      assert.equal(violation(IsFileName(), name), message, String(name));
    }
  });

  test('[bucket-t392] fails names one system cannot write: reserved characters, an end of space or dot, Windows devices, over 255 bytes', () => {
    for (const name of ['a:b', 'a<b', 'a>b', 'a"b', 'a|b', 'a?', '*.txt', 'a.', 'a ', 'a. .']) {
      assert.notEqual(violation(IsFileName(), name), undefined, name);
    }
    for (const name of ['CON', 'nul.txt', 'Com1', 'lpt9.tar.gz', 'aux.', 'PRN']) {
      assert.notEqual(violation(IsFileName(), name), undefined, name);
    }
    // 128 letters of two bytes each are 256 bytes, though only 128 characters.
    assert.equal(violation(IsFileName(), 'ş'.repeat(127)), undefined);
    assert.notEqual(violation(IsFileName(), 'ş'.repeat(128)), undefined);
    assert.notEqual(violation(IsFileName({ maxLength: 300 }), 'a'.repeat(256)), undefined);
  });

  test('[bucket-t233] counts characters, not UTF-16 units, up to maxLength', () => {
    assert.equal(violation(IsFileName(), 'a'.repeat(255)), undefined);
    assert.notEqual(violation(IsFileName(), 'a'.repeat(256)), undefined);
    assert.equal(violation(IsFileName({ maxLength: 3 }), '😀😀😀'), undefined);
    assert.equal(
      violation(IsFileName({ maxLength: 3 }), 'abcd'),
      'Must be a file name of 1 to 3 characters, without / \\ < > : " | ? * and not ending with a space or a dot',
    );
  });

  test('[bucket-t234] refuses a maxLength that is not an integer above 0', () => {
    for (const maxLength of [0, -1, 1.5]) {
      assert.deepEqual(
        wrongOption(() => IsFileName({ maxLength })),
        {
          code: 'leyyo.rule.invalid-option',
          rule: 'leyyo.file.upload.IsFileName',
          option: 'maxLength',
        },
      );
    }
  });

  test('[bucket-t235] gives its JSON Schema, and the pattern agrees with the validator', () => {
    class Upload {
      @Field('string')
      @IsFileName({ maxLength: 100 })
      name!: string;
    }
    const [field] = fieldsOf(Upload);
    const validator = field?.validators[0];
    if (field === undefined || validator === undefined) {
      throw new TypeError('no validator');
    }
    const part = validator.spec.properties?.['json-schema']?.(validator.options, {
      direction: 'input',
      owner: Upload,
      field: 'name',
      scope: 'self',
      node: field.node,
    });
    assert.deepEqual(part, { minLength: 1, maxLength: 100, pattern: FILE_NAME_PATTERN });
    const pattern = new RegExp(FILE_NAME_PATTERN, 'u');
    for (const name of [
      'a.pdf',
      '.env',
      'çağrı.png',
      '.',
      '..',
      'a/b',
      'a\\b',
      'a\tb',
      'a\u007fb',
      'a:b',
      'a.',
      'a ',
      'NUL',
      'nul.txt',
      'null',
      'com0',
    ]) {
      assert.equal(pattern.test(name), violation(IsFileName(), name) === undefined, name);
    }
  });
});

describe('MediaTypeIn', () => {
  test('[bucket-t236] passes the allowed types, with wildcards, parameters and any case', () => {
    const rule = (): FieldDecorator => MediaTypeIn({ allow: ['image/*', 'application/pdf'] });
    for (const type of ['image/png', 'IMAGE/JPEG', 'application/pdf; charset=binary']) {
      assert.equal(violation(rule(), type), undefined, type);
    }
    assert.equal(
      violation(rule(), 'text/html'),
      'Must be one of the media types image/*, application/pdf',
    );
  });

  test('[bucket-t237] a banned type fails, also when it is allowed', () => {
    const rule = (): FieldDecorator => MediaTypeIn({ allow: ['image/*'], ban: ['image/svg+xml'] });
    assert.equal(violation(rule(), 'image/png'), undefined);
    assert.equal(
      violation(rule(), 'Image/SVG+XML; charset=utf-8'),
      'Must not be of the media type image/svg+xml',
    );
    assert.equal(violation(MediaTypeIn({ ban: ['text/*'] }), 'video/mp4'), undefined);
    assert.notEqual(violation(MediaTypeIn({ ban: ['*/*'] }), 'video/mp4'), undefined);
  });

  test('[bucket-t238] a value that is not a media type fails', () => {
    for (const value of ['png', 'image/', '/png', 'image/png/x', 'image/*', 5]) {
      assert.equal(
        violation(MediaTypeIn({ allow: ['*/*'] }), value),
        'Must be a media type',
        String(value),
      );
    }
  });

  test('[bucket-t239] refuses empty lists and patterns that are not media types', () => {
    const cases: [() => unknown, string][] = [
      [() => MediaTypeIn({}), 'allow'],
      [() => MediaTypeIn({ allow: [] }), 'allow'],
      [() => MediaTypeIn({ allow: ['png'] }), 'allow'],
      [() => MediaTypeIn({ ban: ['*/png'] }), 'ban'],
    ];
    for (const [make, option] of cases) {
      assert.deepEqual(wrongOption(make), {
        code: 'leyyo.rule.invalid-option',
        rule: 'leyyo.file.upload.MediaTypeIn',
        option,
      });
    }
  });
});

describe('mediaTypeMatcher', () => {
  test('[bucket-t240] normalizes and matches media types', () => {
    assert.equal(mediaTypeMatcher.normalize(' Text/HTML ; charset=utf-8'), 'text/html');
    assert.equal(mediaTypeMatcher.matches('image/*', 'image/webp'), true);
    assert.equal(mediaTypeMatcher.matches('image/*', 'imagex/webp'), false);
    assert.equal(mediaTypeMatcher.matches('*/*', 'font/woff2'), true);
    assert.equal(mediaTypeMatcher.isAllowed('a/b'), true);
    assert.equal(mediaTypeMatcher.isAllowed('a/b', ['a/*'], ['a/b']), false);
    assert.equal(mediaTypeMatcher.isPattern('image/*'), true);
    assert.equal(mediaTypeMatcher.isMediaType('image/*'), false);
  });
});

describe('empty lists', () => {
  test('[bucket-t265] an empty allow list allows every type that is not banned, in the matcher as in the validator', () => {
    assert.equal(mediaTypeMatcher.isAllowed('image/png', [], ['text/*']), true);
    assert.equal(mediaTypeMatcher.isAllowed('text/html', [], ['text/*']), false);
    assert.equal(violation(MediaTypeIn({ allow: [], ban: ['text/*'] }), 'image/png'), undefined);
    assert.notEqual(violation(MediaTypeIn({ allow: [], ban: ['text/*'] }), 'text/html'), undefined);
  });
});

describe('ImageDimensions', () => {
  test('[bucket-t241] passes an image size inside every limit', () => {
    const rule = (): FieldDecorator =>
      ImageDimensions({ minWidth: 100, maxWidth: 2000, maxHeight: 2000, maxPixels: 4_000_000 });
    assert.equal(violation(rule(), { width: 1024, height: 768 }), undefined);
  });

  test('[bucket-t242] names the limit that failed', () => {
    const cases: [ReturnType<typeof ImageDimensions>, object, string][] = [
      [ImageDimensions({ width: 64 }), { width: 65, height: 64 }, 'Width must be 64 pixels'],
      [ImageDimensions({ height: 64 }), { width: 64, height: 63 }, 'Height must be 64 pixels'],
      [
        ImageDimensions({ minWidth: 100 }),
        { width: 99, height: 1 },
        'Width must be at least 100 pixels',
      ],
      [
        ImageDimensions({ maxWidth: 100 }),
        { width: 101, height: 1 },
        'Width must be at most 100 pixels',
      ],
      [
        ImageDimensions({ minHeight: 100 }),
        { width: 1, height: 99 },
        'Height must be at least 100 pixels',
      ],
      [
        ImageDimensions({ maxHeight: 100 }),
        { width: 1, height: 101 },
        'Height must be at most 100 pixels',
      ],
      [
        ImageDimensions({ maxPixels: 100 }),
        { width: 11, height: 10 },
        'Must have at most 100 pixels',
      ],
    ];
    for (const [rule, value, message] of cases) {
      assert.equal(violation(rule, value), message);
    }
  });

  test('[bucket-t243] checks the ratio with its tolerance, 1% by default', () => {
    assert.equal(violation(ImageDimensions({ ratio: 1 }), { width: 1000, height: 995 }), undefined);
    assert.equal(
      violation(ImageDimensions({ ratio: 1 }), { width: 1000, height: 900 }),
      'Width divided by height must be 1',
    );
    assert.equal(
      violation(ImageDimensions({ ratio: 16 / 9, ratioTolerance: 0.1 }), {
        width: 1600,
        height: 1000,
      }),
      undefined,
    );
    assert.notEqual(violation(ImageDimensions({ ratio: 1 }), { width: 10, height: 0 }), undefined);
  });

  test('[bucket-t244] a limit whose size is missing fails, and so does a value that is not an object', () => {
    assert.equal(
      violation(ImageDimensions({ maxWidth: 10 }), { height: 5 }),
      'Width must be at most 10 pixels',
    );
    assert.equal(violation(ImageDimensions({ ratio: 1 }), {}), 'Width divided by height must be 1');
    assert.equal(violation(ImageDimensions({ maxWidth: 10 }), 'big'), 'Must be an image size');
  });

  test('[bucket-t245] checks a class with width and height fields', () => {
    @ImageDimensions({ maxWidth: 100 })
    class Photo {
      @Field('number')
      width!: number;
      @Field('number')
      height!: number;
    }
    assert.equal(parseInput<Photo>({ width: 100, height: 50 }, Photo).width, 100);
    assert.throws(() => parseInput({ width: 101, height: 50 }, Photo), ValidationError);
  });

  test('[bucket-t270] on a class too, the violation names the limit that failed', () => {
    @ImageDimensions({ minWidth: 640 })
    class Banner {
      @Field('number')
      width!: number;
      @Field('number')
      height!: number;
    }
    try {
      parseInput({ width: 64, height: 64 }, Banner);
      assert.fail('a banner of 64 pixels must fail');
    } catch (e) {
      assert.ok(e instanceof ValidationError);
      assert.equal(e.items[0]?.message, 'Width must be at least 640 pixels');
    }
  });

  test('[bucket-t246] refuses wrong limits', () => {
    const cases: [() => unknown, string][] = [
      [() => ImageDimensions({}), 'options'],
      [() => ImageDimensions({ width: 0 }), 'width'],
      [() => ImageDimensions({ maxPixels: 1.5 }), 'maxPixels'],
      [() => ImageDimensions({ ratio: 0 }), 'ratio'],
      [() => ImageDimensions({ ratio: 1, ratioTolerance: 2 }), 'ratioTolerance'],
      [() => ImageDimensions({ maxWidth: 10, ratioTolerance: 0.1 }), 'ratioTolerance'],
      [() => ImageDimensions({ minWidth: 20, maxWidth: 10 }), 'minWidth'],
      [() => ImageDimensions({ minHeight: 20, maxHeight: 10 }), 'minHeight'],
    ];
    for (const [make, option] of cases) {
      assert.deepEqual(wrongOption(make), {
        code: 'leyyo.rule.invalid-option',
        rule: 'leyyo.file.upload.ImageDimensions',
        option,
      });
    }
  });
});
