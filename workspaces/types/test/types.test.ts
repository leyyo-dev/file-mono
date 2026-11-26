import { describe, expectTypeOf, test } from 'vitest';
import type { Pair, PairWrap, Portion } from '@leyyo/entity-types';
import type {
  DirectUploadLink,
  DirectUploadRequest,
  FilePair,
  FilePortion,
  FilePortionWrap,
  FileWrap,
} from '@leyyo/file-types';

describe('file types', () => {
  test('[file-t49] a file portion is a portion, a file pair a pair with its media type and size', () => {
    expectTypeOf<FilePortion>().toExtend<Portion>();
    expectTypeOf<FilePair>().toExtend<Pair>();
    expectTypeOf<{
      id: 'f1';
      name: 'a.png';
      mimeType: 'image/png';
      sizeBytes: 3;
    }>().toExtend<FilePair>();
    expectTypeOf<{ id: 'f1'; name: 'a.png' }>().not.toExtend<FilePair>();
    expectTypeOf<FilePair['thumbUrl']>().toEqualTypeOf<string | undefined>();
  });

  test('[file-t50] a wrap holds the pair and the values of its use; the stored form the portion', () => {
    expectTypeOf<FileWrap<{ caption: string }>>().toEqualTypeOf<
      PairWrap<FilePair, { caption: string }>
    >();
    expectTypeOf<{ pair: { id: 'f1' }; custom: { caption: 'Front' } }>().toExtend<
      FilePortionWrap<{ caption: string }>
    >();
    expectTypeOf<{ pair: { id: 'f1' } }>().not.toExtend<FileWrap>();
    interface ImagePair extends FilePair {
      width: number;
    }
    expectTypeOf<PairWrap<ImagePair>['pair']['width']>().toEqualTypeOf<number>();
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
