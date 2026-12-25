import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import {
  callSignal,
  DeveloperError,
  fieldsOf,
  parseInput,
  type AnyClass,
  type FieldValidator,
} from '@leyyo/core';
import type { FileProbe } from '@leyyo/file-upload';
import { fileTypeFromBuffer, supportedMimeTypes } from 'file-type';
import { imageSize } from 'image-size';
import { FileProbeTimeoutError } from './errors/file-probe-timeout.error.ts';
import { FileTypeMismatchError } from './errors/file-type-mismatch.error.ts';
import type {
  ContentScanner,
  ContentSniff,
  FileProber,
  ImageSize,
  ProbeCheckOptions,
  ProbeSource,
  ScanContent,
  VideoInfo,
  VideoProbeOptions,
} from './types.ts';

const run = promisify(execFile);

/** The first bytes kept for the type and the image size; a JPEG may put its size after its EXIF. */
const HEAD_BYTES = 512 * 1024;

/** The type of content whose magic bytes are unknown. */
const UNKNOWN_TYPE = 'application/octet-stream';

/** The type of an SVG image, which has no magic bytes (it is XML text). */
const SVG_TYPE = 'image/svg+xml';

/** How many first bytes are read as text to find the start of an SVG. */
const SVG_SCAN_BYTES = 4096;

/** The `<svg` element: its name ends with a space, `>` or `/`. */
const SVG_ELEMENT = /^<svg[\s>/]/i;

/** A doctype that names SVG: `<!DOCTYPE svg ...>`. */
const SVG_DOCTYPE = /^<!doctype\s+svg[\s>[]/i;

/**
 * Other names of the types `mediaType` gives (`file-type`, the table of `@leyyo/file`), as browsers
 * and clients declare them.
 */
const ALIASES: ReadonlyMap<string, string> = new Map([
  ['image/jpg', 'image/jpeg'],
  ['image/pjpeg', 'image/jpeg'],
  ['image/x-png', 'image/png'],
  ['image/vnd.microsoft.icon', 'image/x-icon'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/x-mp3', 'audio/mpeg'],
  ['audio/mpeg3', 'audio/mpeg'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/x-flac', 'audio/flac'],
  ['audio/x-aiff', 'audio/aiff'],
  ['audio/x-aac', 'audio/aac'],
  ['audio/mid', 'audio/midi'],
  ['audio/x-midi', 'audio/midi'],
  ['video/x-msvideo', 'video/vnd.avi'],
  ['video/avi', 'video/vnd.avi'],
  ['video/msvideo', 'video/vnd.avi'],
  ['video/x-matroska', 'video/matroska'],
  ['image/x-ms-bmp', 'image/bmp'],
  ['image/x-bmp', 'image/bmp'],
  ['application/x-bzip', 'application/x-bzip2'],
  ['text/xml', 'application/xml'],
  ['application/x-zip-compressed', 'application/zip'],
  ['application/x-zip', 'application/zip'],
  ['application/x-gzip', 'application/gzip'],
  ['application/x-rar-compressed', 'application/vnd.rar'],
  ['application/javascript', 'text/javascript'],
  ['application/x-javascript', 'text/javascript'],
  ['application/ecmascript', 'text/javascript'],
  ['text/ecmascript', 'text/javascript'],
]);

/** The container of the old Office files; `file-type` names it, not what is in it. */
const CFB_TYPE = 'application/x-cfb';

/** The types whose files are such a container. */
const CFB_CONTENT: ReadonlySet<string> = new Set([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.ms-outlook',
  'application/vnd.ms-project',
  'application/vnd.ms-works',
  'application/vnd.visio',
  'application/x-msi',
]);

/**
 * The types a browser runs or renders with scripts: never stored on a client's word alone, only
 * when the content shows the type (an SVG from its start).
 */
const ACTIVE_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xsl',
  'text/javascript',
]);

/** The types `file-type` gives XML text, an SVG among it. */
const XML_TYPES: ReadonlySet<string> = new Set(['application/xml', 'text/xml']);

/** How long ffprobe may run by default. */
const FFPROBE_TIMEOUT_MS = 30_000;

/** The most ffprobe processes at once; the calls above wait for their turn. */
const MAX_PROCESSES = Math.max(4, availableParallelism());

/**
 * The formats ffprobe may take a file for: containers and streams that hold their media. Never a
 * playlist or a manifest (`hls`, `dash`, `concat`, `sdp`, ...): ffprobe opens the addresses it
 * names, so an uploaded one would make the server send requests inside its network.
 */
const FORMATS = [
  'mov,matroska,webm,avi,mpegts,mpeg,mpegvideo,flv,asf,mxf,ogg',
  'mp3,aac,ac3,eac3,wav,w64,aiff,iff,caf,amr,ape,flac,wv,mpc,mpc8,dsf,voc,qcp',
].join(',');

/** The protocols of an address (with what they run on) and of a path. */
const ADDRESS_PROTOCOLS = 'http,https,tcp,tls,httpproxy';
const PATH_PROTOCOLS = 'file';

/** The validator that asks for a virus scan. */
const IS_VIRUS_FREE = 'leyyo.scanner.IsVirusFree';

/** The package of the default scanner, an optional peer: loaded only when a class asks for a scan. */
const SCANNER_PACKAGE = '@leyyo/scanner';

/** What ffprobe prints with `-of json`. */
interface ProbeOutput {
  format?: { duration?: string };
  streams?: { width?: number; height?: number }[];
}

class FileProberImpl implements FileProber {
  readonly headBytes = HEAD_BYTES;
  private _processes = 0;
  private readonly _waiting: (() => void)[] = [];

  async mediaType(head: Uint8Array): Promise<string> {
    const detected = (await fileTypeFromBuffer(head))?.mime;
    // `file-type` reads an SVG with an XML declaration as XML
    if (detected !== undefined && !XML_TYPES.has(detected)) {
      return detected;
    }
    const start = new TextDecoder().decode(head.subarray(0, SVG_SCAN_BYTES));
    return this._isSvg(start) ? SVG_TYPE : (detected ?? UNKNOWN_TYPE);
  }

  storedType(declared: string | undefined, detected: string): string {
    const found = this._canonical(detected);
    const claimed = declared === undefined ? UNKNOWN_TYPE : this._canonical(declared);
    const stored = this._storedOf(claimed, found);
    if (stored === undefined) {
      throw new FileTypeMismatchError({ declared: claimed, detected: found });
    }
    return stored;
  }

  async sniff(head: Uint8Array, declared: string | undefined): Promise<ContentSniff> {
    const detected = this._canonical(await this.mediaType(head));
    const claimed = declared === undefined ? UNKNOWN_TYPE : this._canonical(declared);
    return { detected, isMatch: this._storedOf(claimed, detected) !== undefined };
  }

  imageSize(head: Uint8Array): ImageSize {
    try {
      const { width, height } = imageSize(head);
      return { width, height };
    } catch {
      return {};
    }
  }

  async video(source: string, options: VideoProbeOptions = {}): Promise<VideoInfo> {
    const command = options.ffprobePath ?? 'ffprobe';
    const timeoutMs = options.timeoutMs ?? FFPROBE_TIMEOUT_MS;
    const args = [
      ...['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json'],
      '-protocol_whitelist',
      /^https?:/i.test(source) ? ADDRESS_PROTOCOLS : PATH_PROTOCOLS,
      ...['-format_whitelist', FORMATS, '-i', source],
    ];
    const signal = options.signal ?? callSignal.signal;
    await this._enter(signal);
    try {
      const { stdout } = await run(command, args, {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        ...(signal === undefined ? {} : { signal }),
      });
      const output = JSON.parse(stdout) as ProbeOutput;
      const duration = Number(output.format?.duration);
      const stream = output.streams?.find((i) => i.width !== undefined);
      return {
        ...(Number.isFinite(duration) ? { durationSeconds: duration } : {}),
        ...(stream?.width === undefined ? {} : { width: stream.width }),
        ...(stream?.height === undefined ? {} : { height: stream.height }),
      };
    } catch (e) {
      signal?.throwIfAborted();
      // The error holds the source, which may be a signed address: it is never passed on
      if ((e as { code?: unknown }).code === 'ENOENT') {
        throw new DeveloperError('leyyo.file.probe.ffprobe-missing', 'ffprobe was not found', {
          command,
        });
      }
      if ((e as { signal?: unknown }).signal === 'SIGKILL' && !isTooLong(e)) {
        throw new FileProbeTimeoutError({ timeoutMs });
      }
      return {};
    } finally {
      this._leave();
    }
  }

  async probe(head: Uint8Array, sizeBytes: number): Promise<FileProbe> {
    const mediaType = await this.mediaType(head);
    return mediaType.startsWith('image/')
      ? { mediaType, sizeBytes, ...this.imageSize(head) }
      : { mediaType, sizeBytes };
  }

  async check<T>(type: AnyClass, source: ProbeSource, options: ProbeCheckOptions = {}): Promise<T> {
    const fields = fieldsOf(type);
    const names = new Set(fields.map((i) => i.name));
    const input: Record<string, unknown> = { ...(await this.probe(source.head, source.sizeBytes)) };
    if (source.name !== undefined) {
      input['name'] = source.name;
    }
    const mediaType = input['mediaType'] as string;
    if (names.has('durationSeconds') && /^(?:video|audio)\//.test(mediaType)) {
      if (source.location === undefined) {
        throw new DeveloperError(
          'leyyo.file.probe.probe-location-missing',
          'The class asks for durationSeconds: give the location of the file',
        );
      }
      const { location } = source;
      const video = await this.video(
        typeof location === 'string' ? location : await location(),
        options,
      );
      Object.assign(input, video);
    }
    const scanFields = fields.filter((i) => asksScan(i.validators)).map((i) => i.name);
    if (scanFields.length > 0) {
      const result = await this._scan(source, options);
      for (const name of scanFields) {
        input[name] = result;
      }
    }
    return parseInput<T>(input, type);
  }

  /** Waits for one of the `MAX_PROCESSES` places of ffprobe. */
  private async _enter(signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted();
    if (this._processes < MAX_PROCESSES) {
      this._processes++;
      return;
    }
    // The place of the call that leaves goes over to this one.
    const turn = Promise.withResolvers<undefined>();
    const start = (): void => {
      turn.resolve(undefined);
    };
    const leave = (): void => {
      const at = this._waiting.indexOf(start);
      // Gone from the queue already: the place is this call's, and `video` gives it on.
      if (at >= 0) {
        this._waiting.splice(at, 1);
        turn.reject(signal?.reason);
      }
    };
    this._waiting.push(start);
    signal?.addEventListener('abort', leave, { once: true });
    try {
      await turn.promise;
    } finally {
      signal?.removeEventListener('abort', leave);
    }
  }

  private _leave(): void {
    const next = this._waiting.shift();
    if (next === undefined) {
      this._processes--;
    } else {
      next();
    }
  }

  /**
   * Whether a text starts as an SVG: an optional byte order mark, then processing instructions
   * (the XML declaration), comments, white space and a doctype naming SVG, in any order, then the
   * `<svg` element. A scan by positions that never steps back, so its time is linear in the text
   * (at most `SVG_SCAN_BYTES`), whatever the text holds.
   */
  private _isSvg(text: string): boolean {
    let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    for (;;) {
      while (at < text.length && /\s/.test(text.charAt(at))) {
        at++;
      }
      if (text.startsWith('<?', at)) {
        const end = text.indexOf('?>', at + 2);
        if (end < 0) {
          return false;
        }
        at = end + 2;
      } else if (text.startsWith('<!--', at)) {
        const end = text.indexOf('-->', at + 4);
        if (end < 0) {
          return false;
        }
        at = end + 3;
      } else if (SVG_DOCTYPE.test(text.slice(at, at + 14))) {
        const end = text.indexOf('>', at);
        if (end < 0) {
          return false;
        }
        at = end + 1;
      } else {
        return SVG_ELEMENT.test(text.slice(at, at + 5));
      }
    }
  }

  /**
   * The type a file of the canonical types `claimed` (declared) and `found` (its content) is
   * stored with; `undefined` when the content contradicts the declaration: magic bytes of another
   * type, none for a type that has them, or a type a browser runs that nothing confirms.
   */
  private _storedOf(claimed: string, found: string): string | undefined {
    if (claimed === UNKNOWN_TYPE || claimed === found) {
      return found;
    }
    if (found === CFB_TYPE && CFB_CONTENT.has(claimed)) {
      return claimed;
    }
    if (found !== UNKNOWN_TYPE || supportedMimeTypes.has(claimed) || ACTIVE_TYPES.has(claimed)) {
      return undefined;
    }
    return claimed;
  }

  /** A media type without its parameters, in lower case, its alias resolved. */
  private _canonical(mediaType: string): string {
    const base = (mediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
    return ALIASES.get(base) ?? base;
  }

  /**
   * Scans the whole content, or asks for the verdict of the stored object when there is no
   * content, with the given scanner or `scanners` of `@leyyo/scanner`.
   */
  private async _scan(source: ProbeSource, options: ProbeCheckOptions): Promise<unknown> {
    const { content, object } = source;
    if (content !== undefined) {
      const scanner = options.scanner ?? (await this._defaultScanner());
      const bytes: ScanContent = typeof content === 'function' ? await content() : content;
      return scanner.scan(bytes);
    }
    if (object === undefined) {
      throw new DeveloperError(
        'leyyo.file.probe.probe-content-missing',
        'The class asks for a virus scan: give the content of the file, or the stored object',
      );
    }
    const scanner = options.scanner ?? (await this._defaultScanner());
    if (scanner.scanObject === undefined) {
      throw new DeveloperError(
        'leyyo.file.probe.scanner-objects-unsupported',
        'The scanner given has no scanObject: give the content of the file instead',
      );
    }
    return scanner.scanObject(object, options.scanWait);
  }

  /** `scanners` of `@leyyo/scanner`, which is loaded only here. */
  private async _defaultScanner(): Promise<ContentScanner> {
    try {
      const loaded = (await import(SCANNER_PACKAGE)) as { scanners?: ContentScanner };
      if (loaded.scanners !== undefined) {
        return loaded.scanners;
      }
    } catch {
      // not installed: reported below
    }
    throw new DeveloperError(
      'leyyo.file.probe.scanner-missing',
      'The class asks for a virus scan: install @leyyo/scanner and attach a scanner, or give one',
    );
  }
}

/** Whether ffprobe was stopped for printing too much, not for taking too long. */
function isTooLong(e: unknown): boolean {
  return (e as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

/** Whether a list of validators asks for a virus scan. */
function asksScan(validators: readonly FieldValidator[]): boolean {
  return validators.some((i) => i.spec.fqn === IS_VIRUS_FREE);
}

/** Reads what a file is from its content. */
export const fileProber: FileProber = new FileProberImpl();

/**
 * The key under which `fileProber` is kept on `globalThis`, for packages that must not depend on
 * this one: the HTTP server of `@leyyo/server` finds it there and checks the content of the files
 * of `@Upload({ types })` with `sniff` once the application has imported this package
 * (`globalThis[Symbol.for(FILE_PROBER_KEY)]`, file-t230).
 */
export const FILE_PROBER_KEY = '@leyyo/file-probe/prober';

(globalThis as Record<symbol, unknown>)[Symbol.for(FILE_PROBER_KEY)] = fileProber;
