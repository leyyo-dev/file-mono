/**
 * What is known of a file: what the client declares when an upload starts, or what
 * `@leyyo/file-probe` reads from its content when it ends. The same validators check both.
 */
export interface FileProbe {
  /** The file name, as the client gives it. */
  name?: string;
  /** The media type (`image/png`): declared by the client, or found from the magic bytes. */
  mediaType: string;
  sizeBytes: number;
  /** Of an image or a video, in pixels; missing when it could not be read. */
  width?: number;
  /** Of an image or a video, in pixels; missing when it could not be read. */
  height?: number;
  /** Of a video or an audio file; missing when it could not be read. */
  durationSeconds?: number;
}

/** Options of `@IsFileName`. */
export interface IsFileNameOptions {
  /**
   * The most characters (code points); 255 by default. A name is never above 255 bytes in UTF-8, the
   * limit of most file systems, whatever this says.
   */
  maxLength?: number;
}

/** Options of `@MediaTypeIn`; at least one of the lists is given and not empty. */
export interface MediaTypeInOptions {
  /**
   * The allowed media types, with wildcards (`image/*`, `*\/*`); missing: every type that is not
   * banned.
   */
  allow?: readonly string[];
  /** The refused media types, with wildcards; a type in both lists is refused. */
  ban?: readonly string[];
}

/** Options of `@ImageDimensions`; sizes in pixels, at least one option is given. */
export interface ImageDimensionsOptions {
  /** Width divided by height, e.g. `1` for square images. */
  ratio?: number;
  /** Allowed difference from `ratio`, relative (`0.01` is 1%); 0.01 by default. */
  ratioTolerance?: number;
  width?: number;
  height?: number;
  minWidth?: number;
  maxWidth?: number;
  minHeight?: number;
  maxHeight?: number;
  /** Width times height. */
  maxPixels?: number;
}

/** Matches media types against patterns with wildcards. */
export interface MediaTypeMatcher {
  /** The media type without its parameters, trimmed and in lower case: `Text/HTML; charset=utf-8` → `text/html`. */
  normalize(mediaType: string): string;
  /** Whether a text is a media type (`type/subtype`, parameters allowed). */
  isMediaType(text: string): boolean;
  /** Whether a text is a pattern: a media type, `type/*` or `*\/*`. */
  isPattern(text: string): boolean;
  /** Whether a media type matches a pattern; both are normalized first. */
  matches(pattern: string, mediaType: string): boolean;
  /**
   * Whether a media type passes the lists: never when a `ban` pattern matches it, otherwise when
   * `allow` is missing or empty, or one of its patterns matches it (as `@MediaTypeIn` reads them).
   */
  isAllowed(mediaType: string, allow?: readonly string[], ban?: readonly string[]): boolean;
}
