import { runtimeInfo } from '@leyyo/core';
import { mediaTypes } from './media-types.ts';

/** Where the name of a download is cut, in characters, its extension included. */
export const DOWNLOAD_NAME_MAX_LENGTH = 200;

/** The service part of a made name when the application has no package name. */
const FALLBACK_SERVICE = 'download';

/** An extension at the end of a name: a dot, then 1 to 10 letters or digits. */
const EXTENSION = /\.([A-Za-z0-9]{1,10})$/;

/** What a name is made from, first given first (file-3). */
export interface FileNameSources {
  /** The decorator's `fileName`, fixed or made from the result. */
  readonly given?: string | undefined;
  /** The name the handler returned with the file. */
  readonly handler?: string | undefined;
  /** The `name` of the file's `FileLookup` (the name it was uploaded with). */
  readonly lookup?: string | undefined;
  /** The media type of the answer; its extension ends the name. */
  readonly mediaType: string;
  /** The time of a made name; now by default. */
  readonly now?: Date;
}

/** The names of downloaded files. */
export interface FileNames {
  /**
   * The name of a download: the first of the decorator's, the handler's and the lookup's names that
   * is left after cleaning, else `{service basic-name}-{yyyyMMdd-HHmmss}.{ext}` in UTC
   * (`orders-api-20261127-143005.xlsx`), never the framework's name. The extension comes from the
   * media type (`mediaTypes.extensionOf`): added when the name has none or one the table does not
   * know, put in place of one that belongs to another type (`report.pdf` sent as PNG is
   * `report.png`).
   */
  of(sources: FileNameSources): string;
  /**
   * A name made safe for `Content-Disposition` and a file system: no path parts, no control or
   * bidirectional characters, no leading dots, at most 200 characters with the extension kept;
   * `undefined` when nothing is left.
   */
  clean(name: string | undefined): string | undefined;
  /** The made name of a media type: `{service}-{yyyyMMdd-HHmmss}.{ext}`, UTC. */
  made(mediaType: string, now?: Date): string;
  /** The name with the extension of the media type (see `of`). */
  withExtension(name: string, mediaType: string): string;
  /**
   * The name, or one not in `taken` (`a.png`, `a (2).png`, ...), compared without case so an
   * archive unpacks on a file system that ignores it; the name given back is added to `taken`.
   */
  unique(name: string, taken: Set<string>): string;
}

class FileNamesImpl implements FileNames {
  of(sources: FileNameSources): string {
    for (const given of [sources.given, sources.handler, sources.lookup]) {
      const cleaned = this.clean(given);
      if (cleaned !== undefined) {
        return this.withExtension(cleaned, sources.mediaType);
      }
    }
    return this.made(sources.mediaType, sources.now);
  }

  clean(name: string | undefined): string | undefined {
    if (name === undefined) {
      return undefined;
    }
    const last = name.split(/[/\\]/).pop() ?? '';
    const cleaned = Array.from(last)
      .filter((c) => !this._isHidden(c.codePointAt(0) ?? 0))
      .join('')
      .trim()
      .replace(/^\.+/, '')
      .trim();
    if (cleaned === '') {
      return undefined;
    }
    return this._limit(cleaned);
  }

  made(mediaType: string, now: Date = new Date()): string {
    const service = runtimeInfo.read().serviceName ?? FALLBACK_SERVICE;
    const iso = now.toISOString();
    const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
    return `${service}-${stamp}.${mediaTypes.extensionOf(mediaType) ?? 'bin'}`;
  }

  withExtension(name: string, mediaType: string): string {
    const wanted = mediaTypes.extensionsOf(mediaType);
    const first = wanted[0];
    if (first === undefined || mediaTypes.baseOf(mediaType) === 'application/octet-stream') {
      // A type without an extension of its own keeps the name as it is.
      return name;
    }
    const found = EXTENSION.exec(name)?.[1]?.toLowerCase();
    if (found !== undefined && wanted.includes(found)) {
      return name;
    }
    const stem =
      found !== undefined && mediaTypes.typeOf(found) !== undefined
        ? name.slice(0, -(found.length + 1))
        : name;
    return this._limit(`${stem === '' ? 'file' : stem}.${first}`);
  }

  unique(name: string, taken: Set<string>): string {
    let candidate = name;
    const extension = EXTENSION.exec(name)?.[0] ?? '';
    const stem = name.slice(0, name.length - extension.length);
    for (let count = 2; taken.has(candidate.toLowerCase()); count++) {
      const suffix = ` (${String(count)})${extension}`;
      candidate =
        Array.from(stem)
          .slice(0, DOWNLOAD_NAME_MAX_LENGTH - suffix.length)
          .join('') + suffix;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  }

  /**
   * C0 and C1 controls, and the bidirectional marks that make `invoice\u202Efdp.exe` look like
   * `invoiceexe.pdf`.
   */
  private _isHidden(code: number): boolean {
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    );
  }

  /** At most `DOWNLOAD_NAME_MAX_LENGTH` characters, cut in the stem so the extension stays. */
  private _limit(name: string): string {
    const chars = Array.from(name);
    if (chars.length <= DOWNLOAD_NAME_MAX_LENGTH) {
      return name;
    }
    const extension = EXTENSION.exec(name)?.[0] ?? '';
    return chars.slice(0, DOWNLOAD_NAME_MAX_LENGTH - extension.length).join('') + extension;
  }
}

/** The names of downloaded files: `fileNames.of({ lookup: 'a.png', mediaType: 'image/png' })`. */
export const fileNames: FileNames = new FileNamesImpl();
