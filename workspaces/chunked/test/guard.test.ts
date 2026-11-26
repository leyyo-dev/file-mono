import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-chunked', () => import('@leyyo/file-chunked'));
