import { packageGuard } from '@leyyo/core';

// Imported first by the entry point, so a second copy fails before any of its code runs. The URL
// lets its texts be found.
packageGuard.register('@leyyo/file-download', import.meta.url);
