import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/file-upload', () => import('@leyyo/file-upload'));
