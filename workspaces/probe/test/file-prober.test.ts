import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DeveloperError, Field, ValidationError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MediaTypeIn } from '@leyyo/file-upload';
import { Max } from '@leyyo/rule-validator';
import {
  FILE_PROBER_KEY,
  FileProbeTimeoutError,
  FileTypeMismatchError,
  fileProber,
} from '@leyyo/file-probe';
import { IsVirusFree, scanners } from '@leyyo/scanner';
import { EICAR, ScannerMemory } from '@leyyo/scanner/testing';
import { testMatch } from '@leyyo/core/testing';

/** A video of 2 seconds, 32 × 24 pixels (H.264), and a tone of 1.5 seconds (AAC). */
const CLIP = fileURLToPath(new URL('./fixtures/clip.mp4', import.meta.url));
const TONE = fileURLToPath(new URL('./fixtures/tone.m4a', import.meta.url));

/** A PNG of 1 × 1 pixels. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** The header of a GIF of 2 × 3 pixels. */
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([2, 0, 3, 0, 0, 0, 0])]);

describe('fileProber', () => {
  test('[bucket-t248] finds the media type from the magic bytes, not from a name or a declaration', async () => {
    assert.equal(await fileProber.mediaType(PNG), 'image/png');
    assert.equal(await fileProber.mediaType(GIF), 'image/gif');
    assert.equal(await fileProber.mediaType(Buffer.from('%PDF-1.7\n')), 'application/pdf');
    assert.equal(await fileProber.mediaType(Buffer.from('just text')), 'application/octet-stream');
  });

  test('[bucket-t249] reads an SVG from its start, also with an XML declaration', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    assert.equal(await fileProber.mediaType(Buffer.from(svg)), 'image/svg+xml');
    assert.equal(
      await fileProber.mediaType(Buffer.from(`<?xml version="1.0"?>\n<!-- logo -->\n${svg}`)),
      'image/svg+xml',
    );
    assert.equal(
      await fileProber.mediaType(Buffer.from('<?xml version="1.0"?><a/>')),
      'application/xml',
    );
  });

  test('[file-t149] reads the start of an SVG in linear time: crafted comments and doctypes finish in milliseconds', async () => {
    // About 300 bytes that took the former expression seconds (it doubled per two comments)
    const crafted = `${'<!---->'.repeat(44)}x`;
    const long = `<?xml version="1.0"?>${'<!-- a -->\n'.repeat(400)}`.slice(0, 4090);
    for (const text of [crafted, `${crafted}<svg>`, long, '<!--'.repeat(1000), ' '.repeat(5000)]) {
      const started = performance.now();
      await fileProber.mediaType(Buffer.from(text));
      assert.ok(
        performance.now() - started < 50,
        `${String(text.length)} characters took too long`,
      );
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const prolog = '\uFEFF<?xml version="1.0"?><?xml-stylesheet href="a.css"?><!-- a --> ';
    assert.equal(
      await fileProber.mediaType(
        Buffer.from(`${prolog}<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">${svg}`),
      ),
      'image/svg+xml',
    );
    assert.equal(
      await fileProber.mediaType(Buffer.from(`<!DOCTYPE html><svg></svg>`)),
      'application/octet-stream',
    );
    assert.equal(
      await fileProber.mediaType(Buffer.from('<!-- open <svg>')),
      'application/octet-stream',
    );
    assert.equal(await fileProber.mediaType(Buffer.from('<svgx/>')), 'application/octet-stream');
  });

  test('[file-t150] the stored type is the detected type; a declaration the content contradicts is refused', () => {
    // The content shows its type: it is stored, and the declaration must name it
    assert.equal(fileProber.storedType('image/png', 'image/png'), 'image/png');
    assert.equal(fileProber.storedType('IMAGE/JPG; q=1', 'image/jpeg'), 'image/jpeg');
    assert.equal(fileProber.storedType(undefined, 'image/png'), 'image/png');
    assert.equal(fileProber.storedType('application/octet-stream', 'image/png'), 'image/png');
    assert.equal(fileProber.storedType('text/xml', 'application/xml'), 'application/xml');
    assert.equal(fileProber.storedType('image/svg+xml', 'image/svg+xml'), 'image/svg+xml');
    // The content shows nothing: an inert declaration stands
    assert.equal(fileProber.storedType('text/csv', 'application/octet-stream'), 'text/csv');
    assert.equal(
      fileProber.storedType(undefined, 'application/octet-stream'),
      'application/octet-stream',
    );
    const refused = (declared: string, detected: string): void => {
      assert.throws(
        () => fileProber.storedType(declared, detected),
        (e: unknown) => {
          assert.ok(e instanceof FileTypeMismatchError);
          testMatch.like(e, { params: { $status: 422, declared, detected } });
          return true;
        },
      );
    };
    refused('image/png', 'image/jpeg');
    refused('text/html', 'image/png');
    // A type with magic bytes the content lacks: HTML declared as PNG
    refused('image/png', 'application/octet-stream');
    // A type a browser runs, which nothing confirms
    refused('text/html', 'application/octet-stream');
    refused('image/svg+xml', 'application/octet-stream');
    refused('application/xhtml+xml', 'application/octet-stream');
  });

  test('[file-t331] content is stored under the names browsers declare for it: old Office files, AVI, Matroska, FLAC', async () => {
    const cfb = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(512),
    ]);
    const detected = await fileProber.mediaType(cfb);
    for (const type of [
      'application/vnd.ms-excel',
      'application/msword',
      'application/vnd.ms-powerpoint',
    ]) {
      assert.equal(fileProber.storedType(type, detected), type);
      assert.equal((await fileProber.sniff(cfb, type)).isMatch, true);
    }
    assert.throws(() => fileProber.storedType('image/png', detected), FileTypeMismatchError);
    assert.throws(
      () => fileProber.storedType('application/vnd.ms-excel', 'application/x-msdownload'),
      FileTypeMismatchError,
    );
    const avi = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0, 1, 0, 0]),
      Buffer.from('AVI LIST'),
      Buffer.alloc(64),
    ]);
    assert.equal(
      fileProber.storedType('video/x-msvideo', await fileProber.mediaType(avi)),
      'video/vnd.avi',
    );
    const flac = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(64)]);
    assert.equal(
      fileProber.storedType('audio/x-flac', await fileProber.mediaType(flac)),
      'audio/flac',
    );
    const matroska = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88]),
      Buffer.from('matroska'),
      Buffer.alloc(64),
    ]);
    assert.equal(
      fileProber.storedType('video/x-matroska', await fileProber.mediaType(matroska)),
      'video/matroska',
    );
  });

  test('[bucket-t250] reads the size of an image from its header; nothing from other content', () => {
    assert.deepEqual(fileProber.imageSize(PNG), { width: 1, height: 1 });
    assert.deepEqual(fileProber.imageSize(GIF), { width: 2, height: 3 });
    assert.deepEqual(fileProber.imageSize(Buffer.from('nope')), {});
  });

  test('[bucket-t251] probe gives a FileProbe, with the size only for images', async () => {
    assert.deepEqual(await fileProber.probe(PNG, PNG.length), {
      mediaType: 'image/png',
      sizeBytes: PNG.length,
      width: 1,
      height: 1,
    });
    assert.deepEqual(await fileProber.probe(Buffer.from('%PDF-1.7\n'), 9), {
      mediaType: 'application/pdf',
      sizeBytes: 9,
    });
    assert.equal(fileProber.headBytes, 512 * 1024);
  });

  test('[bucket-t252] a missing ffprobe is a developer error; output it cannot read is empty', async () => {
    await assert.rejects(
      fileProber.video('/tmp/a.mp4', { ffprobePath: '/nonexistent/ffprobe' }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.file.probe.ffprobe-missing',
    );
    // node answers `-v` with its version, which is no ffprobe output
    assert.deepEqual(await fileProber.video('/tmp/a.mp4', { ffprobePath: process.execPath }), {});
  });

  test('[file-t171] the source, which may be a signed address, is never put into the error of a missing ffprobe', async () => {
    const source = 'https://files.example/a.mp4?X-Amz-Signature=s3cr3t-signature';
    const e = await testTool.rejectionOf(
      fileProber.video(source, { ffprobePath: '/nonexistent/ffprobe' }),
    );
    assert.ok(e instanceof DeveloperError, String(e));
    assert.equal(e.code, 'leyyo.file.probe.ffprobe-missing');
    assert.equal(e.cause, undefined);
    const text = `${e.message} ${JSON.stringify(e.params)} ${JSON.stringify(e)} ${e.stack ?? ''}`;
    assert.equal(text.includes('s3cr3t-signature'), false);
    assert.equal(text.includes('files.example'), false);
  });
});

/** A stand-in for ffprobe: a shell script of these lines, in a folder of its own. */
async function commandOf(...lines: readonly string[]): Promise<{ path: string; folder: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'leyyo-probe-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'ffprobe');
  await writeFile(path, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  return { path, folder };
}

describe('how ffprobe is run', () => {
  test('[file-t311] a file ffprobe did not read in time is an error, so it never passes a rule for want of a duration', async () => {
    class ShortClip {
      @Field('string')
      mediaType!: string;
      @Field('number')
      sizeBytes!: number;
      @Field('number | undefined')
      @Max(10)
      durationSeconds?: number;
    }
    const { path } = await commandOf('exec sleep 5');
    const head = await readFile(CLIP);
    const e = await testTool.rejectionOf(
      fileProber.check(
        ShortClip,
        { head, sizeBytes: head.length, location: 'https://files.example/a?sig=s3cr3t' },
        { ffprobePath: path, timeoutMs: 100 },
      ),
    );
    assert.ok(e instanceof FileProbeTimeoutError, String(e));
    testMatch.same(e.params['timeoutMs'], 100);
    assert.equal(`${JSON.stringify(e)} ${e.stack ?? ''}`.includes('s3cr3t'), false);
  });

  test('[file-t312] ffprobe gets the formats and the protocols it may open, the source after -i, and few run at once', async () => {
    const { path, folder } = await commandOf(
      'printf "%s\\n" "$*" >> "$(dirname "$0")/args"',
      'touch "$(dirname "$0")/run.$$"',
      'ls "$(dirname "$0")" | grep -c "^run" >> "$(dirname "$0")/most"',
      'sleep 0.05',
      'rm "$(dirname "$0")/run.$$"',
      'echo "{}"',
    );
    await Promise.all(
      Array.from({ length: 40 }, () => fileProber.video('-a.mp4', { ffprobePath: path })),
    );
    await fileProber.video('https://files.example/a.mp4', { ffprobePath: path });
    const args = (await readFile(join(folder, 'args'), 'utf8')).trim().split('\n');
    assert.equal(args.length, 41);
    assert.match(args[0] ?? '', /-protocol_whitelist file -format_whitelist mov,.* -i -a\.mp4$/);
    assert.match(args[40] ?? '', /-protocol_whitelist http,https,tcp,tls,httpproxy /);
    assert.doesNotMatch(args[40] ?? '', /[ ,](dash|hls|concat)/);
    const most = (await readFile(join(folder, 'most'), 'utf8')).trim().split('\n').map(Number);
    assert.ok(Math.max(...most) <= Math.max(4, availableParallelism()), String(Math.max(...most)));
  });

  test('[file-t330] a caller that goes ends ffprobe and the wait for its turn; the places are free again', async () => {
    const { path } = await commandOf('exec sleep 5');
    const quick = await commandOf('echo "{}"');
    const controller = new AbortController();
    const startedAt = Date.now();
    const calls = Array.from({ length: Math.max(4, availableParallelism()) + 5 }, () =>
      testTool.rejectionOf(
        fileProber.video('a.mp4', { ffprobePath: path, signal: controller.signal }),
      ),
    );
    await testTool.settle(100);
    const reason = new FileProbeTimeoutError({ timeoutMs: 1 });
    controller.abort(reason);
    for (const e of await Promise.all(calls)) {
      assert.equal(e, reason);
    }
    assert.deepEqual(await fileProber.video('a.mp4', { ffprobePath: quick.path }), {});
    assert.ok(Date.now() - startedAt < 3_000);
  });
});

/** The message of `@IsVirusFree` for an infected file. */
const INFECTED_MESSAGE = 'Contains a virus';

/** The memory scanner of `@leyyo/scanner`, attached and open as `main`. */
async function openScanner(): Promise<ScannerMemory> {
  const scanner = ScannerMemory.create().configure({}).attach();
  await scanner.connect();
  return scanner;
}

class Avatar {
  @Field('string')
  @MediaTypeIn({ allow: ['image/png'] })
  mediaType!: string;
  @Field('number')
  sizeBytes!: number;
  @Field('number')
  width!: number;
  @Field('number')
  height!: number;
}

class SafeAvatar extends Avatar {
  @Field('unknown')
  @IsVirusFree()
  scan: unknown;
}

describe('fileProber.check', () => {
  afterEach(() => {
    scanners.$testReset();
  });

  test('[bucket-t253] reads the type and the size from the content and checks them with the class', async () => {
    const avatar = await fileProber.check<Avatar>(Avatar, { head: PNG, sizeBytes: PNG.length });
    assert.equal(avatar.mediaType, 'image/png');
    assert.equal(avatar.width, 1);
    await assert.rejects(
      fileProber.check(Avatar, { head: GIF, sizeBytes: GIF.length }),
      ValidationError,
    );
  });

  test('[bucket-t254] scans only when a field asks for it, and puts the result into that field', async () => {
    const scanner = await openScanner();
    await fileProber.check(Avatar, { head: PNG, sizeBytes: PNG.length, content: PNG });
    assert.equal(scanner.native.scans, 0);
    // without options.scanner: `scanners` of @leyyo/scanner, loaded on demand
    const safe = await fileProber.check<SafeAvatar>(SafeAvatar, {
      head: PNG,
      sizeBytes: PNG.length,
      content: PNG,
    });
    assert.deepEqual(safe.scan, { verdict: 'clean', threats: [], engines: ['main'] });
    assert.equal(scanner.native.scans, 1);
  });

  test('[bucket-t255] an infected file fails, also when the content comes as a stream', async () => {
    const evil = Buffer.concat([PNG, Buffer.from(EICAR, 'latin1')]);
    const scanner = await openScanner();
    const stream = (): AsyncIterable<Uint8Array> =>
      Readable.from([evil.subarray(0, 10), evil.subarray(10)]);
    await assert.rejects(
      fileProber.check(
        SafeAvatar,
        { head: evil, sizeBytes: evil.length, content: stream },
        { scanner },
      ),
      (e: unknown) => e instanceof ValidationError && e.items[0]?.message === INFECTED_MESSAGE,
    );
    assert.equal(scanner.native.scans, 1);
  });

  test('[bucket-t266] content may be a function that gives the bytes later, as bucket.read does', async () => {
    const scanner = await openScanner();
    const evil = Buffer.concat([PNG, Buffer.from(EICAR, 'latin1')]);
    const read = (): Promise<Uint8Array> => Promise.resolve(evil);
    await assert.rejects(
      fileProber.check(SafeAvatar, { head: evil, sizeBytes: evil.length, content: read }),
      ValidationError,
    );
    assert.equal(scanner.native.scans, 1);
  });

  test('[bucket-t267] without content it asks the scanner for the verdict of the stored object', async () => {
    const scanner = await openScanner();
    const object = { bucket: 'uploads', key: 'avatars/42.png' };
    scanner.putObject(object, PNG);
    const safe = await fileProber.check<SafeAvatar>(SafeAvatar, {
      head: PNG,
      sizeBytes: PNG.length,
      object,
    });
    assert.deepEqual(safe.scan, { verdict: 'clean', threats: [], engines: ['main'] });
  });

  test('[bucket-t268] a stored object still pending fails, and passes once the wait sees its verdict', async () => {
    const scanner = await openScanner();
    const object = { bucket: 'uploads', key: 'avatars/43.png' };
    scanner.putObject(object, PNG, { isPending: true });
    const source = { head: PNG, sizeBytes: PNG.length, object };
    await assert.rejects(
      fileProber.check(SafeAvatar, source),
      (e: unknown) =>
        e instanceof ValidationError &&
        e.items[0]?.message === 'Is still being scanned for viruses',
    );
    setTimeout(() => {
      scanner.finishObject(object);
    }, 30);
    const safe = await fileProber.check<SafeAvatar>(SafeAvatar, source, {
      scanWait: { waitMs: 2000, pollMs: 10 },
    });
    assert.equal((safe.scan as { verdict: string }).verdict, 'clean');
  });

  test('[bucket-t269] an object needs a scanner with scanObject', async () => {
    const contentOnly = { scan: () => Promise.resolve({}) };
    await assert.rejects(
      fileProber.check(
        SafeAvatar,
        { head: PNG, sizeBytes: PNG.length, object: { bucket: 'b', key: 'k' } },
        { scanner: contentOnly },
      ),
      (e: unknown) =>
        e instanceof DeveloperError && e.code === 'leyyo.file.probe.scanner-objects-unsupported',
    );
  });

  test('[bucket-t256] a scan without content, or with no scanner attached, is a developer error', async () => {
    await assert.rejects(
      fileProber.check(SafeAvatar, { head: PNG, sizeBytes: PNG.length }),
      (e: unknown) =>
        e instanceof DeveloperError && e.code === 'leyyo.file.probe.probe-content-missing',
    );
    await assert.rejects(
      fileProber.check(SafeAvatar, { head: PNG, sizeBytes: PNG.length, content: PNG }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.scanner.none-attached',
    );
  });

  test('[bucket-t257] a duration is read only when the class has durationSeconds, and needs a location', async () => {
    class Clip {
      @Field('string')
      mediaType!: string;
      @Field('number')
      sizeBytes!: number;
      @Field('number')
      durationSeconds!: number;
    }
    // an MP4 header: ftyp box
    const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
    await assert.rejects(
      fileProber.check(Clip, { head: mp4, sizeBytes: mp4.length }),
      (e: unknown) =>
        e instanceof DeveloperError && e.code === 'leyyo.file.probe.probe-location-missing',
    );
    await assert.rejects(
      fileProber.check(
        Clip,
        { head: mp4, sizeBytes: mp4.length, location: '/tmp/a.mp4' },
        {
          ffprobePath: '/nonexistent/ffprobe',
        },
      ),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.file.probe.ffprobe-missing',
    );
  });
});

/** Whether ffprobe is on the PATH; the tests on real media need it. */
const hasFfprobe = ((): boolean => {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfprobe)('real media (needs ffprobe)', () => {
  test('[bucket-t261] reads the duration and the size of a video', async () => {
    const video = await fileProber.video(CLIP);
    assert.equal(video.durationSeconds, 2);
    assert.equal(video.width, 32);
    assert.equal(video.height, 24);
  });

  test('[bucket-t262] reads the duration of an audio file, which has no size', async () => {
    assert.deepEqual(await fileProber.video(TONE), { durationSeconds: 1.5 });
  });

  test('[file-t313] a file that names other addresses makes ffprobe open none of them', async () => {
    const asked: string[] = [];
    const inner = createServer((request, response) => {
      asked.push(request.url ?? '');
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => inner.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void inner.close());
    const { port } = inner.address() as AddressInfo;
    const base = `http://127.0.0.1:${String(port)}/`;
    const folder = await mkdtemp(join(tmpdir(), 'leyyo-probe-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const files: Readonly<Record<string, string>> = {
      'hls.m3u8': `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n${base}hls.ts\n#EXT-X-ENDLIST\n`,
      'dash.mpd':
        '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" ' +
        'mediaPresentationDuration="PT5S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">' +
        `<Period><AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="1">` +
        `<BaseURL>${base}dash.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      'list.ffconcat': `ffconcat version 1.0\nfile '${base}concat.mp4'\n`,
    };
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(folder, name), text);
      assert.deepEqual(await fileProber.video(join(folder, name)), {}, name);
    }
    // The same files behind an address, as a bucket's short-lived link gives them.
    const store = createServer((request, response) => {
      response.end(files[(request.url ?? '').slice(1)] ?? '');
    });
    await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void store.close());
    const link = `http://127.0.0.1:${String((store.address() as AddressInfo).port)}/`;
    for (const name of Object.keys(files)) {
      assert.deepEqual(await fileProber.video(`${link}${name}`), {}, name);
    }
    assert.deepEqual(asked, []);
  });

  test('[file-t314] a clip is read from an address too', async () => {
    const bytes = await readFile(CLIP);
    const store = createServer((_request, response) => response.end(bytes));
    await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void store.close());
    const { port } = store.address() as AddressInfo;
    const video = await fileProber.video(`http://127.0.0.1:${String(port)}/clip`);
    assert.equal(video.durationSeconds, 2);
  });

  test('[bucket-t263] a file that is not media gives nothing', async () => {
    assert.deepEqual(await fileProber.video(fileURLToPath(import.meta.url)), {});
  });

  test('[bucket-t264] check reads the type from the bytes and the duration with ffprobe, then runs the rules', async () => {
    class ShortClip {
      @Field('string')
      @MediaTypeIn({ allow: ['video/*'] })
      mediaType!: string;
      @Field('number')
      sizeBytes!: number;
      @Field('number')
      @Max(3)
      durationSeconds!: number;
    }
    const bytes = await readFile(CLIP);
    const head = bytes.subarray(0, fileProber.headBytes);
    const clip = await fileProber.check<ShortClip>(ShortClip, {
      head,
      sizeBytes: bytes.length,
      location: CLIP,
    });
    assert.equal(clip.mediaType, 'video/mp4');
    assert.equal(clip.durationSeconds, 2);

    class TinyClip {
      @Field('string')
      mediaType!: string;
      @Field('number')
      sizeBytes!: number;
      @Field('number')
      @Max(1)
      durationSeconds!: number;
    }
    await assert.rejects(
      fileProber.check(TinyClip, { head, sizeBytes: bytes.length, location: CLIP }),
      ValidationError,
    );
  });
});

describe('fileProber.sniff', () => {
  test('[file-t229] sniff tells a program sent as an image from the image itself, without throwing', async () => {
    // An ELF and a Windows program: magic bytes of their own type
    const elf = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
      Buffer.alloc(56),
    ]);
    const script = Buffer.from('#!/bin/sh\nrm -rf /tmp/x\n');
    testMatch.same(await fileProber.sniff(elf, 'image/png'), {
      detected: 'application/x-elf',
      isMatch: false,
    });
    // No magic bytes, for a type that has them
    testMatch.same(await fileProber.sniff(script, 'image/png'), {
      detected: 'application/octet-stream',
      isMatch: false,
    });
    testMatch.same(await fileProber.sniff(PNG, 'image/png'), {
      detected: 'image/png',
      isMatch: true,
    });
    testMatch.same(await fileProber.sniff(PNG, 'image/x-png'), {
      detected: 'image/png',
      isMatch: true,
    });
    // Text without magic bytes fits a text type, as storedType keeps it
    testMatch.same(await fileProber.sniff(Buffer.from('a,b\n1,2\n'), 'text/csv'), {
      detected: 'application/octet-stream',
      isMatch: true,
    });
  });

  test('[file-t230] the package keeps fileProber on globalThis for the HTTP server', () => {
    assert.equal(FILE_PROBER_KEY, '@leyyo/file-probe/prober');
    assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for(FILE_PROBER_KEY)], fileProber);
  });
});
