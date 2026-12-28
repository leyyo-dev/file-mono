import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A `replace` names a version of the file (`given`) that is not its current one (`version`):
 * someone replaced it meanwhile. The caller reads it again (`info`) and decides.
 */
@ErrorDef(FQN, { message: 'The file {{id}} is at version {{version}}, not {{given}}' })
export class FileVersionConflictError extends ConflictError {}
