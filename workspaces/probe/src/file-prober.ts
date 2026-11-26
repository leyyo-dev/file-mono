import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DeveloperError,
  fieldsOf,
  parseInput,
  type AnyClass,
  type FieldValidator,
} from '@leyyo/core';
import type { FileProbe } from '@leyyo/file-upload';
import { fileTypeFromBuffer } from 'file-type';
import { imageSize } from 'image-size';
import type {
  ContentScanner,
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

/**
 * The start of an SVG: an optional byte order mark, XML declaration, comments and doctype, then the
 * `<svg` element.
 */
const SVG_START =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>/]/i;

/** The types `file-type` gives XML text, an SVG among it. */
const XML_TYPES: ReadonlySet<string> = new Set(['application/xml', 'text/xml']);

/** How long ffprobe may run by default. */
const FFPROBE_TIMEOUT_MS = 30_000;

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

  async mediaType(head: Uint8Array): Promise<string> {
    const detected = (await fileTypeFromBuffer(head))?.mime;
    // `file-type` reads an SVG with an XML declaration as XML
    if (detected !== undefined && !XML_TYPES.has(detected)) {
      return detected;
    }
    const start = new TextDecoder().decode(head.subarray(0, 4096));
    return SVG_START.test(start) ? SVG_TYPE : (detected ?? UNKNOWN_TYPE);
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
    const args = ['-v', 'error', '-show_entries', 'format=duration:stream=width,height'];
    try {
      const { stdout } = await run(command, [...args, '-of', 'json', source], {
        timeout: options.timeoutMs ?? FFPROBE_TIMEOUT_MS,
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
      // The error holds the source, which may be a signed address: it is never passed on
      if ((e as { code?: unknown }).code === 'ENOENT') {
        throw new DeveloperError('leyyo.bucket.ffprobe-missing', 'ffprobe was not found', {
          command,
        });
      }
      return {};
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
          'leyyo.bucket.probe-location-missing',
          'The class asks for durationSeconds: give the location of the file',
        );
      }
      const video = await this.video(source.location, options);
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
        'leyyo.bucket.probe-content-missing',
        'The class asks for a virus scan: give the content of the file, or the stored object',
      );
    }
    const scanner = options.scanner ?? (await this._defaultScanner());
    if (scanner.scanObject === undefined) {
      throw new DeveloperError(
        'leyyo.bucket.scanner-objects-unsupported',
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
      'leyyo.bucket.scanner-missing',
      'The class asks for a virus scan: install @leyyo/scanner and attach a scanner, or give one',
    );
  }
}

/** Whether a list of validators asks for a virus scan. */
function asksScan(validators: readonly FieldValidator[]): boolean {
  return validators.some((i) => i.spec.fqn === IS_VIRUS_FREE);
}

/** Reads what a file is from its content. */
export const fileProber: FileProber = new FileProberImpl();
