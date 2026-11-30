import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  FILE_HOOKS_KEY,
  FileHook,
  FileHookSetup,
  FileNotFoundError,
  fileHooks,
  FileVersionConflictError,
  type FileContent,
  type FileLookup,
  type FileSaveInput,
} from '@leyyo/file';
import { FileHookMemory } from '@leyyo/file/testing';

afterEach(async () => {
  await testResets.$testRun();
});

/** The key of the developer error a call throws or rejects with, or `undefined`. */
const keyOf = (call: () => unknown): Promise<string | undefined> => testTool.rejectionCodeOf(call);

/** The bytes as a stream of two chunks. */
const streamOf = (text: string): FileContent => {
  const bytes = Buffer.from(text);
  return Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]);
};

/** The bytes of a stream as text. */
const textOf = async (content: FileContent): Promise<string> => {
  const parts: Uint8Array[] = [];
  for await (const part of content) {
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
};

/** A hook with only the required operations, as a minimal SDK would write it. */
class BareHook extends FileHook {
  static create(name?: string): FileHookSetup<BareHook> {
    return new FileHookSetup(name, (n) => new BareHook(n));
  }
  lookups(): Promise<FileLookup[]> {
    return Promise.resolve([]);
  }
  save(_content: FileContent, input: FileSaveInput): Promise<FileLookup> {
    return Promise.resolve({ id: 'f1', name: input.name, mimeType: input.mimeType, sizeBytes: 0 });
  }
  claim(): Promise<void> {
    return Promise.resolve();
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
  delete(): Promise<void> {
    return Promise.resolve();
  }
}

const owner = { urn: 'test.shop.Product', id: '42' };
const other = { urn: 'test.shop.Product', id: '43' };

describe('setup and pool', () => {
  test('[file-t57] a hook is attached by name, main by default; names are kebab-case and unique', async () => {
    const main = BareHook.create().attach();
    const images = BareHook.create('images').attach();
    assert.equal(fileHooks.get(), main);
    assert.equal(fileHooks.get('images'), images);
    assert.equal(fileHooks.find('none'), undefined);
    testMatch.same(
      fileHooks.list().map((h) => h.name),
      ['main', 'images'],
    );
    // Packages that never import @leyyo/file find the pool on globalThis.
    assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for(FILE_HOOKS_KEY)], fileHooks);
    assert.equal(await keyOf(() => fileHooks.get('none')), 'leyyo.file.hook.not-found');
    assert.equal(await keyOf(() => BareHook.create().attach()), 'leyyo.file.hook.name-taken');
    assert.equal(await keyOf(() => BareHook.create('Bad_Name')), 'leyyo.file.hook.invalid-name');
    const setup = BareHook.create('once');
    setup.attach();
    assert.equal(await keyOf(() => setup.attach()), 'leyyo.file.hook.attached');
  });

  test('[file-t58] the start attaches the setups left without attach and opens every hook', async () => {
    const opened: string[] = [];
    class OpenHook extends BareHook {
      static override create(name?: string): FileHookSetup<OpenHook> {
        return new FileHookSetup(name, (n) => new OpenHook(n));
      }
      override open(): Promise<void> {
        opened.push(this.name);
        return Promise.resolve();
      }
    }
    const setup = OpenHook.create('later');
    assert.equal(fileHooks.find('later'), undefined);
    await fileHooks.start();
    assert.equal(setup.isAttached, true);
    testMatch.same(opened, ['later']);
    await fileHooks.stop();
  });

  test('[file-t59] the optional operations have flags; a hook without one refuses it as a developer error', async () => {
    const bare = BareHook.create().attach();
    assert.deepEqual([bare.hasInfo, bare.hasContent, bare.hasReplace], [false, false, false]);
    assert.equal(await keyOf(() => bare.info('f1')), 'leyyo.file.hook.unsupported');
    assert.equal(await keyOf(() => bare.exists('f1')), 'leyyo.file.hook.unsupported');
    assert.equal(await keyOf(() => bare.content('f1')), 'leyyo.file.hook.unsupported');
    assert.equal(
      await keyOf(() => bare.replace('f1', streamOf('x'), { mimeType: 'text/plain', version: 1 })),
      'leyyo.file.hook.unsupported',
    );
    const memory = FileHookMemory.create('memory').attach();
    assert.deepEqual([memory.hasInfo, memory.hasContent, memory.hasReplace], [true, true, true]);
  });
});

describe('memory hook', () => {
  test('[file-t60] a saved file is newly until a record claims it; the same idempotency key gives the same file', async () => {
    const hook = FileHookMemory.create().attach();
    const lookup = await hook.save(streamOf('hello'), {
      name: 'a.txt',
      mimeType: 'text/plain',
      idempotencyKey: 'u1',
    });
    testMatch.like(lookup, { name: 'a.txt', mimeType: 'text/plain', sizeBytes: 5 });
    assert.equal(
      (
        await hook.save(streamOf('hello'), {
          name: 'a.txt',
          mimeType: 'text/plain',
          idempotencyKey: 'u1',
        })
      ).id,
      lookup.id,
    );
    testMatch.like(await hook.info(lookup.id), { state: 'newly', version: 1, owners: [] });
    await hook.claim({ owner, files: [lookup.id] });
    await hook.claim({ owner, files: [lookup.id] });
    testMatch.like(await hook.info(lookup.id), { state: 'claimed', owners: [owner] });
    testMatch.same(await hook.lookups([lookup.id, 'missing']), [lookup]);
    assert.equal(await hook.lookup('missing'), undefined);
    assert.equal(
      await textOf(await hook.content(lookup.id, { startBytes: 1, endBytes: 3 })),
      'ell',
    );
    await assert.rejects(hook.claim({ owner, files: ['missing'] }), FileNotFoundError);
    // A newly file nobody claimed expires; a claimed one stays.
    const lost = await hook.save(streamOf('x'), { name: 'b.txt', mimeType: 'text/plain' });
    assert.equal(hook.expireNewly(), 1);
    assert.equal(await hook.exists(lost.id), false);
    assert.equal(await hook.exists(lookup.id), true);
  });

  test('[file-t61] a release lets files go, all of the owner without files; the last owner deletes them; replace checks the version', async () => {
    const hook = FileHookMemory.create().attach();
    const a = await hook.save(streamOf('aa'), { name: 'a', mimeType: 'text/plain' });
    const b = await hook.save(streamOf('bb'), { name: 'b', mimeType: 'text/plain' });
    await hook.claim({ owner, files: [a.id, b.id] });
    await hook.claim({ owner: other, files: [a.id] });
    await hook.release({ owner, files: [a.id] });
    testMatch.like(await hook.info(a.id), { owners: [other] });
    await hook.release({ owner });
    testMatch.like(hook.calls.at(-1), { op: 'release', files: [], owner });
    assert.equal(await hook.exists(b.id), false);
    await assert.rejects(
      hook.replace(a.id, streamOf('new'), { mimeType: 'text/plain', version: 2 }),
      FileVersionConflictError,
    );
    testMatch.like(
      await hook.replace(a.id, streamOf('new'), { mimeType: 'text/csv', version: 1 }),
      {
        mimeType: 'text/csv',
        sizeBytes: 3,
      },
    );
    await hook.delete([a.id, 'missing']);
    testMatch.same(hook.ids, []);
  });
});
