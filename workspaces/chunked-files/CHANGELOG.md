# Changelog

## 0.1.18 (2026-12-29)

chunked: a client that stops for 100 ms in a part has its bytes in the store (file-348)

## 0.1.17 (2026-12-28)

IsFileName stands in file-upload, the name limits of a download and an upload have their own names (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.16 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.15 (2026-12-26)

file-chunked-files: needs file-chunked 0.2.37 for createChunkDigest

## 0.1.14 (2026-12-26)

file-chunked: the digest of a chunk is a CRC-32, not a SHA-256 (nvl-1056, file-t346)

## 0.1.13 (2026-12-25)

file: direct uploads, scans and markers hold on parallel calls and failures

## 0.1.12 (2026-12-24)

floors raised

## 0.1.11 (2026-12-24)

chunked uploads: a part goes straight to its store, without the whole chunk in between (file-236)

## 0.1.10 (2026-12-24)

uploads: a call waits for the opening of a late uploader and a failed one is tried again; routes loaded later are checked at their first call (record-39)

## 0.1.9 (2026-12-24)

one part buffer per upload on bucket 2.0.50; file hooks and chunked uploaders attached late are opened (file-236, record-39)

## 0.1.8 (2026-12-23)

a chunked upload reads its parts straight into their buffer and writes arrived pieces in batches (file-236)

## 0.1.7 (2026-12-23)

tests: the suite passes against the built packages (test:dist); internals read from the source only

## 0.1.6 (2026-12-13)

Cut the parts a chunk cut mid-body filled at once (file-250)

## 0.1.5 (2026-12-13)

Raise the floor of @leyyo/file-chunked in file-chunked-files to the stream types

## 0.1.4 (2026-12-13)

Write a tus chunk as it arrives: a cut chunk keeps the bytes that came (file-234)

## 0.1.3 (2026-12-11)

file-chunked: test the drain's quiet window; file-chunked-files: test that a start drops an open chunk not at the upload's offset

## 0.1.2 (2026-12-11)

README promises name their tests (placeholder ids resolved)

## 0.1.1 (2026-12-11)

file-mono: raise the floors the publish asked for

## 0.1.0 (2026-12-11)

file-chunked-files: the chunk store on the file system (`ChunkedFiles`), durable across restarts and kills, with open chunks written as they arrive
