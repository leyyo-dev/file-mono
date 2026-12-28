# Changelog

## 0.1.19 (2026-12-28)

IsFileName stands in file-upload, the name limits of a download and an upload have their own names (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.18 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.17 (2026-12-26)

file: ChunkedUpload and DirectUpload are method decorators in their types (common-http 2.0.99 types its route decorators by target; nvl-1039)

## 0.1.16 (2026-12-25)

file: direct uploads, scans and markers hold on parallel calls and failures

## 0.1.15 (2026-12-24)

fileHooks.opened: a hook attached a moment ago is used once it is open (file-t283)

## 0.1.14 (2026-12-24)

uploads: a call waits for the opening of a late uploader and a failed one is tried again; routes loaded later are checked at their first call (record-39)

## 0.1.13 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 0.1.12 (2026-12-11)

file-chunked: README says how an application attaches its own chunk store
