// The shared tests of the file packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/file-chunked/testing`.
import './leyyo/guard.ts';

export { chunkStoreSuite, type ChunkStoreSuiteSetup } from './store-suite.ts';
export { chunkedUploadSuite, type ChunkedSuiteSetup } from './suite.ts';
