import { describe, expectTypeOf, test } from 'vitest';
import type { DisplayLookup, LookupWrap, BaseRef } from '@leyyo/entity-types';
import type {
  DirectUploadLink,
  DirectUploadRequest,
  FileLookup,
  FileRef,
  FileRefWrap,
  FileWrap,
} from '@leyyo/file-types';

describe('file types', () => {
  test('[file-t49] a file ref is a ref, a file lookup a lookup with its media type and size', () => {
    expectTypeOf<FileRef>().toExtend<BaseRef>();
    expectTypeOf<FileLookup>().toExtend<DisplayLookup>();
    expectTypeOf<{
      id: 'f1';
      name: 'a.png';
      mimeType: 'image/png';
      sizeBytes: 3;
    }>().toExtend<FileLookup>();
    expectTypeOf<{ id: 'f1'; name: 'a.png' }>().not.toExtend<FileLookup>();
    expectTypeOf<FileLookup['thumbUrl']>().toEqualTypeOf<string | undefined>();
  });

  test('[file-t50] a wrap holds the lookup and the values of its use; the stored form the ref', () => {
    expectTypeOf<FileWrap<{ caption: string }>>().toEqualTypeOf<
      LookupWrap<FileLookup, { caption: string }>
    >();
    expectTypeOf<{ lookup: { id: 'f1' }; custom: { caption: 'Front' } }>().toExtend<
      FileRefWrap<{ caption: string }>
    >();
    expectTypeOf<{ lookup: { id: 'f1' } }>().not.toExtend<FileWrap>();
    interface ImageLookup extends FileLookup {
      width: number;
    }
    expectTypeOf<LookupWrap<ImageLookup>['lookup']['width']>().toEqualTypeOf<number>();
  });

  test('[file-t105] a direct upload is declared by name, type and size, and answered by a put link', () => {
    expectTypeOf<{
      name: 'a.png';
      mediaType: 'image/png';
      sizeBytes: 3;
    }>().toExtend<DirectUploadRequest>();
    expectTypeOf<DirectUploadLink['method']>().toEqualTypeOf<'PUT'>();
    expectTypeOf<DirectUploadLink['headers']>().toEqualTypeOf<Record<string, string>>();
    expectTypeOf<{
      uploadId: 'x';
      url: 'u';
      method: 'PUT';
    }>().not.toExtend<DirectUploadLink>();
  });
});
