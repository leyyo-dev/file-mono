/** One media type of the table: its extensions (the first is the one names get) and its traits. */
interface MediaTypeEntry {
  readonly type: string;
  readonly extensions: readonly string[];
  /** A browser may show it in its tab (`inline`) without running a user's script: images, PDF. */
  readonly isInlineSafe?: boolean;
  /** Its content starts with magic bytes a prober reads (`@leyyo/file-probe`). */
  readonly hasSignature?: boolean;
}

/**
 * The one table of media types and file extensions of file-mono: downloads name their files
 * from it, exports and archives take their extension from it. A type it lacks has no extension
 * (`bin` where a name needs one).
 */
const TABLE: readonly MediaTypeEntry[] = [
  { type: 'image/png', extensions: ['png'], isInlineSafe: true, hasSignature: true },
  { type: 'image/jpeg', extensions: ['jpg', 'jpeg'], isInlineSafe: true, hasSignature: true },
  { type: 'image/gif', extensions: ['gif'], isInlineSafe: true, hasSignature: true },
  { type: 'image/webp', extensions: ['webp'], isInlineSafe: true, hasSignature: true },
  { type: 'image/avif', extensions: ['avif'], isInlineSafe: true, hasSignature: true },
  { type: 'image/bmp', extensions: ['bmp'], isInlineSafe: true, hasSignature: true },
  { type: 'image/x-icon', extensions: ['ico'], isInlineSafe: true, hasSignature: true },
  { type: 'image/tiff', extensions: ['tif', 'tiff'], hasSignature: true },
  { type: 'image/heic', extensions: ['heic'], hasSignature: true },
  // A user's SVG may carry a script: never inline.
  { type: 'image/svg+xml', extensions: ['svg'] },
  { type: 'application/pdf', extensions: ['pdf'], isInlineSafe: true, hasSignature: true },
  { type: 'application/zip', extensions: ['zip'], hasSignature: true },
  { type: 'application/gzip', extensions: ['gz'], hasSignature: true },
  { type: 'application/x-tar', extensions: ['tar'], hasSignature: true },
  { type: 'application/x-7z-compressed', extensions: ['7z'], hasSignature: true },
  { type: 'application/vnd.rar', extensions: ['rar'], hasSignature: true },
  {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extensions: ['xlsx'],
    hasSignature: true,
  },
  {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extensions: ['docx'],
    hasSignature: true,
  },
  {
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extensions: ['pptx'],
    hasSignature: true,
  },
  { type: 'application/vnd.ms-excel', extensions: ['xls'], hasSignature: true },
  { type: 'application/msword', extensions: ['doc'], hasSignature: true },
  { type: 'application/vnd.oasis.opendocument.spreadsheet', extensions: ['ods'] },
  { type: 'application/vnd.oasis.opendocument.text', extensions: ['odt'] },
  { type: 'application/json', extensions: ['json'] },
  { type: 'application/x-ndjson', extensions: ['ndjson'] },
  { type: 'application/xml', extensions: ['xml'] },
  { type: 'application/octet-stream', extensions: ['bin'] },
  { type: 'text/plain', extensions: ['txt'] },
  { type: 'text/csv', extensions: ['csv'] },
  { type: 'text/tab-separated-values', extensions: ['tsv'] },
  { type: 'text/markdown', extensions: ['md'] },
  { type: 'text/html', extensions: ['html', 'htm'] },
  { type: 'text/calendar', extensions: ['ics'] },
  { type: 'video/mp4', extensions: ['mp4'], hasSignature: true },
  { type: 'video/webm', extensions: ['webm'], hasSignature: true },
  { type: 'video/quicktime', extensions: ['mov'], hasSignature: true },
  { type: 'audio/mpeg', extensions: ['mp3'], hasSignature: true },
  { type: 'audio/mp4', extensions: ['m4a'], hasSignature: true },
  { type: 'audio/ogg', extensions: ['ogg'], hasSignature: true },
  { type: 'audio/wav', extensions: ['wav'], hasSignature: true },
  { type: 'font/woff2', extensions: ['woff2'], hasSignature: true },
];

/** The media types of file-mono and their file extensions, from one table. */
export interface MediaTypes {
  /**
   * The type without its parameters, in lower case: `Text/CSV; charset=utf-8` → `text/csv`.
   */
  baseOf(mediaType: string): string;
  /**
   * The extension a file of the type is named with, without the dot (`jpg` for `image/jpeg`);
   * `undefined` for a type the table lacks.
   */
  extensionOf(mediaType: string): string | undefined;
  /** Every extension of the type (`jpg`, `jpeg`); empty for a type the table lacks. */
  extensionsOf(mediaType: string): readonly string[];
  /** The type of an extension (`png`, `.PNG`), or `undefined` for one the table lacks. */
  typeOf(extension: string): string | undefined;
  /**
   * Whether a browser may show the type in its tab (`Content-Disposition: inline`): raster images
   * and PDF; never HTML, SVG or text a user uploaded.
   */
  isInlineSafe(mediaType: string): boolean;
  /** Whether the content of the type starts with magic bytes a prober reads. */
  hasSignature(mediaType: string): boolean;
}

class MediaTypesImpl implements MediaTypes {
  private readonly _byType = new Map(TABLE.map((i) => [i.type, i]));
  private readonly _byExtension = new Map(
    TABLE.flatMap((i) => i.extensions.map((e) => [e, i.type] as const)),
  );

  baseOf(mediaType: string): string {
    return (mediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
  }

  extensionOf(mediaType: string): string | undefined {
    return this._byType.get(this.baseOf(mediaType))?.extensions[0];
  }

  extensionsOf(mediaType: string): readonly string[] {
    return this._byType.get(this.baseOf(mediaType))?.extensions ?? [];
  }

  typeOf(extension: string): string | undefined {
    return this._byExtension.get(extension.replace(/^\./, '').toLowerCase());
  }

  isInlineSafe(mediaType: string): boolean {
    return this._byType.get(this.baseOf(mediaType))?.isInlineSafe === true;
  }

  hasSignature(mediaType: string): boolean {
    return this._byType.get(this.baseOf(mediaType))?.hasSignature === true;
  }
}

/** The media types of file-mono: `mediaTypes.extensionOf('image/jpeg')` is `jpg`. */
export const mediaTypes: MediaTypes = new MediaTypesImpl();
