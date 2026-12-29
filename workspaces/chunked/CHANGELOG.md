# Changelog

## 0.2.41 (2026-12-29)

chunked: a client that stops for 100 ms in a part has its bytes in the store (file-348)

## 0.2.40 (2026-12-28)

IsFileName stands in file-upload, the name limits of a download and an upload have their own names (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.2.39 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.2.38 (2026-12-26)

file: ChunkedUpload and DirectUpload are method decorators in their types (common-http 2.0.99 types its route decorators by target; nvl-1039)

## 0.2.37 (2026-12-26)

file-chunked: the digest of a chunk is a CRC-32, not a SHA-256 (nvl-1056, file-t346)

## 0.2.35 (2026-12-25)

file: durationSeconds of a video uploaded in chunks is read in every form, through a signed link or a temp file (file-t344, file-t345)

## 0.2.34 (2026-12-25)

file: direct uploads, scans and markers hold on parallel calls and failures

## 0.2.33 (2026-12-24)

chunked uploads: a part goes straight to its store, without the whole chunk in between (file-236)

## 0.2.32 (2026-12-24)

fileHooks.opened: a hook attached a moment ago is used once it is open (file-t283)

## 0.2.31 (2026-12-24)

uploads: a call waits for the opening of a late uploader and a failed one is tried again; routes loaded later are checked at their first call (record-39)

## 0.2.30 (2026-12-24)

one part buffer per upload on bucket 2.0.50; file hooks and chunked uploaders attached late are opened (file-236, record-39)

## 0.2.29 (2026-12-23)

a chunked upload reads its parts straight into their buffer and writes arrived pieces in batches (file-236)

## 0.2.28 (2026-12-23)

the memory reason: a blank option no longer hides the variable, and the first use checks a store that no start checked (prd.12)

## 0.2.27 (2026-12-23)

tests: the suite passes against the built packages (test:dist); internals read from the source only

## 0.2.26 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 0.2.25 (2026-12-17)

Chunk routes take their chunk size as body limit; tus OPTIONS answered (file-254)

## 0.2.24 (2026-12-16)

Chunked uploads name, move and sweep their temp files through uploadFiles of the server (file-2)

## 0.2.23 (2026-12-14)

Creations of one caller at once never pass maxActivePerCaller (file-175)

## 0.2.22 (2026-12-13)

Cut the parts a chunk cut mid-body filled at once (file-250)

## 0.2.21 (2026-12-13)

Write a tus chunk as it arrives: a cut chunk keeps the bytes that came (file-234)

## 0.2.20 (2026-12-11)

use backgroundWork's { isPending } instead of deferring the run by hand (common-1567)

## 0.2.19 (2026-12-11)

memory refusal: the fix leads with the one-line reason for a single-pod application, the shared store second (common-1872)

## 0.2.18 (2026-12-11)

file-chunked: test the drain's quiet window; file-chunked-files: test that a start drops an open chunk not at the upload's offset

## 0.2.17 (2026-12-11)

README promises name their tests (placeholder ids resolved)

## 0.2.16 (2026-12-11)

file-chunked: README says how an application attaches its own chunk store

## 0.2.15 (2026-12-11)

file: chunked records and the chunked-files workspace

## 0.2.14 (2026-12-10)

file-chunked: HEAD waits for the chunk of its upload being written

## 0.2.13 (2026-12-10)

file: renew the completion claim while saving, HEAD completes an upload stuck at full offset, memory chunk store refused in production, content sniff of @leyyo/file-probe, cut chunks documented

## 0.2.12 (2026-12-10)

File: per-stall completion deadline, stalled and corrupt upload errors, fenced multipart ownership

## 0.2.11 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names
