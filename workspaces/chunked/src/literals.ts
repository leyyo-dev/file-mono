import { defineLiteral } from '@leyyo/core';
import { ChunkedFileFormItems } from './chunked-file-form.ts';
import { ChunkedUploadStateItems } from './chunked-upload-state.ts';
import { FQN } from './leyyo/namespace.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(ChunkedUploadStateItems, FQN.of('ChunkedUploadState'));
defineLiteral(ChunkedFileFormItems, FQN.of('ChunkedFileForm'));
