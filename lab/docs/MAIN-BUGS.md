# Bugs of main reproduced in the lab

Everything here was observed with the unpatched binary (commit dfae811). None
is fixed by the patch; the patch's diff does not touch them. Counts in the
race scenarios (F13, F14) change a little from run to run.

Commands, from the repository root:

```bash
lab/run.sh main disk          # or s3, pg: the scenario matrix, results/main-<profile>.tsv
lab/bin/up main disk && lab/bin/runner node /lab/bugs/repro.mjs   # direct reproductions
lab/bugs/server-secret.sh main
```

## 1. disk/postgres: a `$files` row deleted by a transaction leaves its blob forever

- **Scenario:** `bugs/repro.mjs` block B1; F13 and F14 on the disk and pg profiles.
- **Expected:** when the sweep row goes, the blob goes.
- **Observed:** `transact 200; sweep rows 0; owner marker "null"; blob still in ["disk"]`.
  The sweeper removes the queue row and the marker, never the blob. F13 (two
  uploads to one path, 20 rounds): 20 orphan blobs on disk and on pg, none on S3.
- **With the patch:** unchanged for a disk/postgres default store. Named
  destinations are S3 stores and are swept.

## 2. An upload whose transaction fails leaves its blob behind, unqueued (every backend)

- **Scenario:** F09, F10, F11; without fault injection, `bugs/repro.mjs` block B2 and F14.
- **Expected:** a failed upload leaves no object, or leaves it in the sweep queue.
- **Observed:** F09 to F11: `orphan object in [default], marker s3/default-bucket, sweep rows 0`
  (the same on disk and pg). Without injection, an upload racing a storage
  delete of the same path answers `400 validation-failed "Missing required
  attribute $files/path"` and leaves one marker with no `$files` row and no
  queue row (second round of the reproduction; 7 of 20 rounds of F14 on disk,
  4 of 20 on S3).
- **With the patch:** the destination path repeats the sequence (PUT, then
  transaction), so the orphan appears in the destination too. In a paid bucket
  this is storage nobody will ever sweep. It is the most relevant inherited risk.

## 3. Two concurrent uploads to one path: the losing blob is only removed by the sweeper

- **Scenario:** F13.
- **Observed:** both uploads answer 200 and one row per path remains. The
  losing location is queued by the update trigger: on S3 the sweeper deletes it
  after the grace (32 days by default), on disk/postgres never (bug 1). No data
  is lost.

## 4. Switching `STORAGE_BACKEND` makes stored files unreadable and undeletable

- **Scenario:** `bugs/repro.mjs` block B6 (disk, then the same nodes restarted with s3).
- **Expected:** the file stays readable, since its owner marker says where it is.
- **Observed:** `before the switch GET 200; after the switch GET 404; storage delete 200; blob still in ["disk"]; sweep rows 0`.
- **With the patch:** unchanged for the global backend. Per-app destinations
  do follow the marker (F17, F18).

## 5. `/storage/serve` ignores `Range`; large uploads are held in memory

- **Scenario:** F29, F03.
- **Observed:** on disk, `Range: bytes=0-9` gets `200` with the whole body.
  Four concurrent 90 MB uploads on a node capped at 1 GiB all succeed, with a
  peak of 948 MiB (disk) and 941 MiB (S3): no crash, little room.

## 6. The sweeper's claim reads the whole marker table when its own store is a minority

- **Measured** with 1,000,500 markers (900,000 `disk`) and 105,726 due queue rows:
  a disk node's claim takes 57 ms, a postgres node's (nothing to claim) 334 ms,
  an S3 node's whose bucket has 500 markers 322 ms. Once per node per sweep
  interval.
- **With the patch:** each named destination adds one claim of the same shape
  (27 to 100 ms in the same data set; see FINDINGS.md).

## 7. A node given `SERVER_SECRET` does not boot on an empty database

- **Scenario:** `bugs/server-secret.sh main`.
- **Expected:** it boots.
- **Observed:** `Error: webhook signing key: SQL Exception: undefined-table`,
  exit code 1. `rust_server_config` is created only by the code that generates
  a secret when `SERVER_SECRET` is empty, and the webhook key loader reads the
  table unconditionally. One boot without the variable creates the table; then
  the same command boots. The lab therefore starts its nodes without
  `SERVER_SECRET`.

## 8. A failed S3 PUT leaves its owner-marker row (minor)

- **Scenario:** F04 on the s3 profile.
- **Observed:** `owner markers left behind by the failed upload: 1`: a row in
  `rust_file_backends` with no object, no `$files` row and no queue row.
  Garbage in one table only; the patch behaves the same for a destination.

## Suspected, not confirmed here

- A `DELETE` answered with `404 NoSuchBucket` being counted as success: not
  exercised on either binary. F31 shows the neighbouring case on the patch: a
  `DELETE` of a key that does not exist in the bucket is accepted, as S3
  specifies, and the queue row is removed.
- Two S3 nodes whose default buckets have the same name on different
  endpoints claiming each other's rows: not exercised on main. Named
  destinations with the same bucket name do not mix (F27).
- Stream blobs after a backend switch, stream blobs never cleaned, the
  upload-URL consumption order and the app directory left after a backend
  switch: not exercised.
