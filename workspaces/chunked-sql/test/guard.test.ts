import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-chunked-sql', () => import('@leyyo/file-chunked-sql'));
