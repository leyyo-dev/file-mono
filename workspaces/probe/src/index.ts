import './guard.ts';

export { FileTypeMismatchError } from './errors/index.ts';
export { fileProber } from './file-prober.ts';
export type {
  ContentScanner,
  FileProber,
  ImageSize,
  ProbeCheckOptions,
  ProbeObject,
  ProbeSource,
  ScanContent,
  VideoInfo,
  VideoProbeOptions,
} from './types.ts';
