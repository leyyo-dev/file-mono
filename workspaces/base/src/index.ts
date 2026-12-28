import './leyyo/guard.ts';
import './literals.ts';

export type { FileLookup, FileRef, FileRefWrap, FileWrap } from '@leyyo/file-types';
export { FileNotFoundError, FileVersionConflictError } from './errors/index.ts';
export { FILE_HOOK_DEFAULT_NAME, FileHook, FileHookSetup } from './file-hook.ts';
export { FILE_HOOKS_KEY, fileHooks, type FileHookPool } from './file-hooks.ts';
export { FileStateItems, type FileState } from './file-state.ts';
export {
  DOWNLOAD_NAME_MAX_LENGTH,
  fileNames,
  type FileNameSources,
  type FileNames,
} from './file-names.ts';
export { FileHookHost } from './host.ts';
export { mediaTypes, type MediaTypes } from './media-types.ts';
export type {
  FileClaim,
  FileContent,
  FileInfo,
  FileLocation,
  FileOwner,
  FileRange,
  FileRelease,
  FileReplaceInput,
  FileSaveInput,
} from './types.ts';
