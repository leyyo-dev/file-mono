import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-testing', () => import('@leyyo/file-testing'));
