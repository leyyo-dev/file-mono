import type { AnyClass } from '@leyyo/core';
import type { FileProbe } from '@leyyo/file-upload';

/** The size of an image in pixels; what could not be read is missing. */
export interface ImageSize {
  width?: number;
  height?: number;
}

/** What ffprobe read of a video; what could not be read is missing. */
export interface VideoInfo {
  durationSeconds?: number;
  width?: number;
  height?: number;
}

/** Options of `fileProber.video`. */
export interface VideoProbeOptions {
  /** The ffprobe command; `ffprobe` (from `PATH`) by default. */
  ffprobePath?: string;
  /** How long ffprobe may run; 30 seconds by default. Over it is `FileProbeTimeoutError`. */
  timeoutMs?: number;
  /**
   * Ends ffprobe, or the wait for its turn, when the caller goes; the signal of the running call
   * (`callSignal`) by default. The promise rejects with its reason.
   */
  signal?: AbortSignal;
}

/** Content as a scanner reads it: the bytes, or a stream of them. */
export type ScanContent = Uint8Array | AsyncIterable<Uint8Array>;

/**
 * A stored object that a scanning service watches, as `scanObject` of `@leyyo/scanner` takes it
 * (`ScanObject`): the storage's own bucket or container, the key and, for a versioned storage, the
 * version. Declared here so this package needs `@leyyo/scanner` only when it scans.
 */
export interface ProbeObject {
  bucket: string;
  key: string;
  version?: string;
}

/** What scans for viruses; `scanners` of `@leyyo/scanner` by default. */
export interface ContentScanner {
  /** Scans the content; its result is checked by `@IsVirusFree` of `@leyyo/scanner`. */
  scan(content: ScanContent): Promise<unknown>;
  /**
   * The verdict a scanning service has for a stored object (`scanners.scanObject`); needed only
   * for a source with `object`.
   */
  scanObject?(
    object: ProbeObject,
    options?: { waitMs?: number; pollMs?: number },
  ): Promise<unknown>;
}

/** A file to check with `fileProber.check`. */
export interface ProbeSource {
  /** The first bytes of the file (`fileProber.headBytes`), or all of it when it is smaller. */
  head: Uint8Array;
  sizeBytes: number;
  /** The name the client gave; checked only when the class has a `name` field. */
  name?: string;
  /**
   * The whole content, read once per scan: the bytes, or a function giving them (`bucket.read(key)`)
   * or opening a new stream of them. Needed when the class asks for a virus scan.
   */
  content?: Uint8Array | (() => AsyncIterable<Uint8Array> | Promise<Uint8Array>);
  /**
   * The stored object a scanning service watches (GuardDuty for S3, Defender for Storage): the scan
   * asks the scanner for its verdict (`scanObject`) instead of sending `content`. Used when there
   * is no `content`; a verdict still `pending` fails `@IsVirusFree`.
   */
  object?: ProbeObject;
  /**
   * A path or a short-lived address ffprobe reads. Needed when the class has a `durationSeconds`
   * field and the file is a video or an audio file; a function is called only then, so a link is
   * signed or a file written only for a check that reads it.
   */
  location?: string | (() => Promise<string>);
}

/**
 * What `fileProber.sniff` read of a file against the media type its client declared: the type of
 * its content and whether that content fits the declared type (`storedType` takes it).
 */
export interface ContentSniff {
  /** The type `mediaType` read from the content; `application/octet-stream` when unknown. */
  readonly detected: string;
  /** Whether the content fits the declared type; `false` where `storedType` would refuse it. */
  readonly isMatch: boolean;
}

/** Options of `fileProber.check`. */
export interface ProbeCheckOptions extends VideoProbeOptions {
  /** The scanner of `@IsVirusFree`; `scanners` of `@leyyo/scanner` by default. */
  scanner?: ContentScanner;
  /**
   * How long a scan of `object` waits for the service's verdict, in milliseconds, and how often it
   * looks (`scanObject`'s `waitMs`, `pollMs`); one look by default.
   */
  scanWait?: { waitMs?: number; pollMs?: number };
}

/**
 * Reads what a file is from its content, never from what the client declares: the media type from
 * its magic bytes, the size of an image from its header, the duration of a video with ffprobe.
 */
export interface FileProber {
  /** How many first bytes of a file `mediaType` and `imageSize` need: 512 KiB. */
  readonly headBytes: number;
  /**
   * The media type from the magic bytes of the first bytes (`file-type`); an SVG, which has none,
   * from its start; `application/octet-stream` when it is unknown.
   */
  mediaType(head: Uint8Array): Promise<string>;
  /** The size of an image from its header (`image-size`); empty when it is not an image it reads. */
  imageSize(head: Uint8Array): ImageSize;
  /**
   * The duration and the size of a video or an audio file, read by ffprobe from a path or an
   * address (a short-lived link of the bucket); empty when ffprobe cannot read it. ffprobe takes
   * the file only for a container of media, never for a playlist or a manifest, whose addresses it
   * would open.
   * @throws {FileProbeTimeoutError} 504 when ffprobe did not end within `timeoutMs`.
   * @throws {DeveloperError} `leyyo.file.probe.ffprobe-missing` when the ffprobe command is not found.
   */
  video(source: string, options?: VideoProbeOptions): Promise<VideoInfo>;
  /**
   * The media type a file is stored with, from the type its client declared (`Content-Type` of
   * the link, `filetype` of tus; parameters and case ignored, common aliases such as `image/jpg`
   * taken as their type) and the type `mediaType` read from its content:
   * - the content has magic bytes: their type, which the declared type must name (or the client
   *   declared none, or `application/octet-stream`);
   * - it has none: the declared type, unless that type has magic bytes the content lacks (a
   *   "PNG" that is text) or is one a browser runs (HTML, XHTML, SVG, XML, JavaScript);
   *   `application/octet-stream` without a declaration.
   * @throws {FileTypeMismatchError} 422 when the content contradicts the declaration.
   */
  storedType(declared: string | undefined, detected: string): string;
  /**
   * Reads the type of a file from its first bytes and tells whether it fits the type its client
   * declared, by the rule of `storedType`, without throwing: a program sent as `image/png` is no
   * match. The HTTP server of `@leyyo/server` calls it (through `FILE_PROBER_KEY`) on every file
   * of an `@Upload({ types })` field (file-t229).
   * @param head - The first bytes of the file (`headBytes`), or all of it when it is smaller.
   * @param declared - The media type its client declared.
   */
  sniff(head: Uint8Array, declared: string | undefined): Promise<ContentSniff>;
  /** The media type and, for an image, its size, as `FileProbe` for the validators of `@leyyo/file-upload`. */
  probe(head: Uint8Array, sizeBytes: number): Promise<FileProbe>;
  /**
   * Reads what the rules of a class need from the content, then checks it with them
   * (`parseInput`): the media type and an image's size always, a video's duration when the class
   * has a `durationSeconds` field, a virus scan when a field has `@IsVirusFree` (its result goes
   * into that field). Nothing a rule does not ask for is read, and nothing is taken from what the
   * client declared.
   * @throws {ValidationError} when a rule fails.
   * @throws {FileProbeTimeoutError} 504 when the duration was not read in time.
   * @throws {DeveloperError} `leyyo.file.probe.probe-content-missing` (a scan without `content` or `object`),
   * `leyyo.file.probe.probe-location-missing` (a duration without `location`),
   * `leyyo.file.probe.scanner-objects-unsupported` (an `object` with a scanner that has no `scanObject`),
   * `leyyo.file.probe.scanner-missing` (a scan without a scanner and without `@leyyo/scanner`).
   */
  check<T>(type: AnyClass, source: ProbeSource, options?: ProbeCheckOptions): Promise<T>;
}
