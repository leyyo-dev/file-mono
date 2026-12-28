// The entry point imports this module before any other code of the package, so a second copy
// fails here, before it defines its validators again. @leyyo/core comes first: it loads the
// Symbol.metadata polyfill the decorators of the package need. The URL lets its texts be found.
import { packageGuard } from '@leyyo/core';

packageGuard.register('@leyyo/file-upload', import.meta.url);
