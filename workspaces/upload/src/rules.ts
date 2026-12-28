import { defineValidator, type ErrorParams } from '@leyyo/core';
import { byKind, failOption } from '@leyyo/rule';
import { mediaTypeMatcher } from './media-type-matcher.ts';
import type { ImageDimensionsOptions, IsFileNameOptions, MediaTypeInOptions } from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The most characters `@IsFileName` lets a name have, unless its `maxLength` says otherwise. */
export const UPLOAD_NAME_MAX_LENGTH = 255;

/** The most bytes of a file name in UTF-8, the limit of most file systems (ext4, APFS, XFS). */
const FILE_NAME_MAX_BYTES = 255;

/** The ratio tolerance of `@ImageDimensions` by default: 1%. */
export const RATIO_TOLERANCE = 0.01;

/**
 * The JSON Schema pattern of a file name (without its length): none of `/ \ < > : " | ? *` and no
 * control characters, no space or dot at the end (so never `.` or `..`), not a device name of
 * Windows with or without an extension (`CON`, `nul.txt`). Tested with the `u` flag; the device
 * names have both cases, as a JSON Schema pattern has no flag for it.
 */
export const FILE_NAME_PATTERN =
  '^(?!(?:[cC][oO][nN]|[pP][rR][nN]|[aA][uU][xX]|[nN][uU][lL]|(?:[cC][oO][mM]|[lL][pP][tT])[1-9])(?:\\.|$))' +
  '[^/\\\\<>:"|?*\\u0000-\\u001F\\u007F]*[^/\\\\<>:"|?*\\u0000-\\u001F\\u007F .]$';
const FILE_NAME = new RegExp(FILE_NAME_PATTERN, 'u');

const IS_FILE_NAME = FQN.of('IsFileName');
const MEDIA_TYPE_IN = FQN.of('MediaTypeIn');
const IMAGE_DIMENSIONS = FQN.of('ImageDimensions');

/**
 * The number of code points of a text, as JSON Schema's `maxLength` counts them (an emoji of one
 * code point is 1, not 2 UTF-16 units).
 */
function codePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    // a high surrogate followed by a low one is a single code point
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index++;
      }
    }
    count++;
  }
  return count;
}

/** A whole number above 0, when given. */
function checkSize(rule: string, value: unknown, option: string): void {
  if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
    failOption(rule, option, 'an integer, 1 or more');
  }
}

/**
 * The name of one file, portable to Linux, macOS and Windows (`summary.pdf`): 1 to `maxLength`
 * characters (code points, 255 by default) and at most 255 bytes in UTF-8, none of
 * `/ \ < > : " | ? *` and no control characters, not ending with a space or a dot, not a device
 * name of Windows (`CON`, `nul.txt`, `COM1`); any other value fails. A name that passes never leaves
 * its folder and can be written on every one of them.
 */
export const IsFileName = defineValidator<IsFileNameOptions | undefined>({
  fqn: IS_FILE_NAME,
  validate: (options) => {
    checkSize(IS_FILE_NAME, options?.maxLength, 'maxLength');
  },
  message:
    'Must be a file name of 1 to {{max}} characters, without / \\ < > : " | ? * and not ending with a space or a dot',
  properties: byKind({
    string: (options: IsFileNameOptions | undefined) => ({
      minLength: 1,
      maxLength: options?.maxLength ?? UPLOAD_NAME_MAX_LENGTH,
      pattern: FILE_NAME_PATTERN,
    }),
  }),
  check: (value, options) => {
    const max = options?.maxLength ?? UPLOAD_NAME_MAX_LENGTH;
    if (typeof value !== 'string') {
      return { max };
    }
    const isName =
      codePoints(value) <= max &&
      Buffer.byteLength(value, 'utf8') <= FILE_NAME_MAX_BYTES &&
      FILE_NAME.test(value);
    return isName ? undefined : { max };
  },
});

/** Checks a list of patterns of `@MediaTypeIn`, when given. */
function checkPatterns(list: unknown, option: string): void {
  if (list === undefined) {
    return;
  }
  if (
    !Array.isArray(list) ||
    !list.every((i) => typeof i === 'string' && mediaTypeMatcher.isPattern(i))
  ) {
    failOption(MEDIA_TYPE_IN, option, 'a list of media types, type/* or */*');
  }
}

/**
 * A media type that passes the lists: never one a `ban` pattern matches, otherwise one of `allow`
 * (every type when `allow` is missing). Patterns take wildcards (`image/*`, `*\/*`); parameters
 * (`; charset=utf-8`) and the case are ignored. A value that is not a media type fails.
 */
export const MediaTypeIn = defineValidator<MediaTypeInOptions>({
  fqn: MEDIA_TYPE_IN,
  validate: (options) => {
    checkPatterns(options.allow, 'allow');
    checkPatterns(options.ban, 'ban');
    if ((options.allow?.length ?? 0) === 0 && (options.ban?.length ?? 0) === 0) {
      failOption(MEDIA_TYPE_IN, 'allow', 'a list that is not empty, or a ban list');
    }
  },
  message: 'Must be one of the media types {{allowed}}',
  variants: {
    invalid: 'Must be a media type',
    banned: 'Must not be of the media type {{mediaType}}',
  },
  check: (value, options): ErrorParams | undefined => {
    if (typeof value !== 'string' || !mediaTypeMatcher.isMediaType(value)) {
      return { $variant: 'invalid' };
    }
    const mediaType = mediaTypeMatcher.normalize(value);
    if (options.ban?.some((p) => mediaTypeMatcher.matches(p, mediaType)) === true) {
      return { $variant: 'banned', mediaType };
    }
    if (options.allow !== undefined && options.allow.length > 0) {
      return options.allow.some((p) => mediaTypeMatcher.matches(p, mediaType))
        ? undefined
        : { allowed: options.allow.join(', ') };
    }
    return undefined;
  },
});

/** One limit of `@ImageDimensions`: its variant, its option, the value it reads and its test. */
type DimensionLimit = [
  variant: string,
  limit: number | undefined,
  actual: number | undefined,
  isFit: (actual: number, limit: number) => boolean,
];

/** A size of an image, when it is one. */
function sizeOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * An image size, `{ width, height }` in pixels (a field of that shape, or a class with those
 * fields), that fits the limits: exact `width` and `height`, their minimums and maximums, the most
 * pixels and a ratio (width / height) with its tolerance (1% by default). A limit whose size is
 * missing fails.
 */
export const ImageDimensions = defineValidator<ImageDimensionsOptions, 'field' | 'class'>({
  fqn: IMAGE_DIMENSIONS,
  targets: ['field', 'class'],
  validate: (options) => {
    const sizes = [
      'width',
      'height',
      'minWidth',
      'maxWidth',
      'minHeight',
      'maxHeight',
      'maxPixels',
    ] as const;
    for (const option of sizes) {
      checkSize(IMAGE_DIMENSIONS, options[option], option);
    }
    const { ratio, ratioTolerance } = options;
    if (ratio !== undefined && (!Number.isFinite(ratio) || ratio <= 0)) {
      failOption(IMAGE_DIMENSIONS, 'ratio', 'a number above 0');
    }
    if (ratioTolerance !== undefined) {
      if (ratio === undefined) {
        failOption(IMAGE_DIMENSIONS, 'ratioTolerance', 'a ratio next to it');
      }
      if (!Number.isFinite(ratioTolerance) || ratioTolerance < 0 || ratioTolerance > 1) {
        failOption(IMAGE_DIMENSIONS, 'ratioTolerance', 'a number from 0 to 1');
      }
    }
    if ((options.minWidth ?? 0) > (options.maxWidth ?? Infinity)) {
      failOption(IMAGE_DIMENSIONS, 'minWidth', 'not above maxWidth');
    }
    if ((options.minHeight ?? 0) > (options.maxHeight ?? Infinity)) {
      failOption(IMAGE_DIMENSIONS, 'minHeight', 'not above maxHeight');
    }
    if (ratio === undefined && sizes.every((i) => options[i] === undefined)) {
      failOption(IMAGE_DIMENSIONS, 'options', 'at least one limit');
    }
  },
  message: 'Must be an image size',
  variants: {
    width: 'Width must be {{limit}} pixels',
    height: 'Height must be {{limit}} pixels',
    'min-width': 'Width must be at least {{limit}} pixels',
    'max-width': 'Width must be at most {{limit}} pixels',
    'min-height': 'Height must be at least {{limit}} pixels',
    'max-height': 'Height must be at most {{limit}} pixels',
    'max-pixels': 'Must have at most {{limit}} pixels',
    ratio: 'Width divided by height must be {{limit}}',
  },
  check: (value, options): ErrorParams | undefined => {
    if (typeof value !== 'object' || value === null) {
      return {};
    }
    const width = sizeOf((value as { width?: unknown }).width);
    const height = sizeOf((value as { height?: unknown }).height);
    const pixels = width !== undefined && height !== undefined ? width * height : undefined;
    const limits: DimensionLimit[] = [
      ['width', options.width, width, (a, l) => a === l],
      ['height', options.height, height, (a, l) => a === l],
      ['min-width', options.minWidth, width, (a, l) => a >= l],
      ['max-width', options.maxWidth, width, (a, l) => a <= l],
      ['min-height', options.minHeight, height, (a, l) => a >= l],
      ['max-height', options.maxHeight, height, (a, l) => a <= l],
      ['max-pixels', options.maxPixels, pixels, (a, l) => a <= l],
    ];
    for (const [variant, limit, actual, isFit] of limits) {
      if (limit !== undefined && (actual === undefined || !isFit(actual, limit))) {
        return { $variant: variant, limit, actual };
      }
    }
    const { ratio } = options;
    if (ratio !== undefined) {
      const actual = width !== undefined && height ? width / height : undefined;
      const tolerance = options.ratioTolerance ?? RATIO_TOLERANCE;
      if (actual === undefined || Math.abs(actual - ratio) / ratio > tolerance) {
        return { $variant: 'ratio', limit: ratio, actual };
      }
    }
    return undefined;
  },
});
