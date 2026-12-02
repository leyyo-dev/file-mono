// The entry point imports this module before any other code of the package, so a second copy
// fails here. @leyyo/core comes first.
import { packageGuard } from '@leyyo/core';

packageGuard.register('@leyyo/file-probe', import.meta.url);
