import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-direct', () => import('@leyyo/file-direct'));
