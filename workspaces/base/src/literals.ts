import { defineLiteral } from '@leyyo/core';
import { FileStateItems } from './file-state.ts';
import { FQN } from './leyyo/namespace.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(FileStateItems, FQN.of('FileState'));
