# Changelog

## 2.0.21 (2026-12-28)

IsFileName stands in file-upload, the name limits of a download and an upload have their own names (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.20 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.19 (2026-12-24)

floors raised

## 2.0.18 (2026-12-24)

chunked uploads: a part goes straight to its store, without the whole chunk in between (file-236)

## 2.0.17 (2026-12-23)

tests: the suite passes against the built packages (test:dist); internals read from the source only

## 2.0.16 (2026-12-23)

chunk links read in ordered pages by after for every upload (record-60)

## 2.0.15 (2026-12-23)

loops over a changing set page by after (record-60)

## 2.0.14 (2026-12-23)

loops over a set that changes page by the order value and the keys seen, not by offset (record-60)

## 2.0.13 (2026-12-23)

real-server fixes: expired uploads page by a unique order; a completion of a gone multipart upload on Ceph is not-found (file-259, bucket-330)

## 2.0.12 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.11 (2026-12-11)

file-mono: raise the floors the publish asked for

## 2.0.10 (2026-12-11)

file: chunked records and the chunked-files workspace

## 2.0.9 (2026-12-10)

file: renew the completion claim while saving, HEAD completes an upload stuck at full offset, memory chunk store refused in production, content sniff of @leyyo/file-probe, cut chunks documented

## 2.0.8 (2026-12-10)

File: chunked-records needs file-chunked 0.2.12

## 2.0.7 (2026-12-10)

File: per-stall completion deadline, stalled and corrupt upload errors, fenced multipart ownership

## 2.0.6 (2026-12-07)

Docs: RECORD_TABLE_PREFIX, the new name of the record table prefix

## 2.0.5 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names
