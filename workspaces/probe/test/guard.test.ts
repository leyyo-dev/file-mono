import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-probe', () => import('@leyyo/file-probe'));
