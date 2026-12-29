# Findings

Results of one full run of `lab/run-all.sh` (67 minutes on a 16-core, 15 GB
machine, on the code as it is after the review described below; `results/run-all/summary.tsv`). The per-scenario table is
`results/COMPARISON.md`; this file says what the numbers mean.

## Gates

| Check | main (dfae811) | patch |
|---|---|---|
| `cargo fmt --check` | pass | pass |
| `cargo clippy --workspace --all-targets -- -D warnings` | pass | pass |
| `cargo test --workspace` (Postgres 17) | 337 passed, 0 failed | 361 passed, 0 failed (the 24 new tests) |
| storage e2e of CI, MinIO (`bin/ci-e2e <bin> minio`) | 6 of 7 pass | 7 of 7 pass |
| storage e2e of CI, RustFS (`bin/ci-e2e <bin> rustfs`) | 6 of 7 pass | 7 of 7 pass |
| Worker wasm build (`worker-build --emscripten --release`) | not run | builds |

The e2e set is `streams-test`, `multinode-storage-test` (postgres nodes and S3
nodes), `s3-storage-test` (twice: before and after nodes with destinations
join the same database), `s3-hard-delete-test` and the new
`storage-destinations-test`. The one that fails on main is the new one, at its
first `INSERT INTO rust_app_storage` (`relation "rust_app_storage" does not
exist`): the test does exercise the patch.

## Scenario matrix

| Default store | main | patch |
|---|---|---|
| disk | 12 pass, 5 fail, 19 N/A | 26 pass, 8 fail, 2 N/A |
| s3 | 20 pass, 4 fail, 12 N/A | 31 pass, 5 fail, 0 N/A |
| pg | 12 pass, 5 fail, 19 N/A | 26 pass, 8 fail, 2 N/A |

On Postgres 17 the subset F16, F18, F20, F23, F26 passes on the patch.

### Every failure on the patch, and why

| Scenario | Profiles | Invariant | Cause |
|---|---|---|---|
| F09, F10, F11: the upload's transaction fails or the node dies before the commit | all | I2 | bug of main (MAIN-BUGS.md, 2). Fails on main too. On the patch the scenario runs against the destination and against the default store, so it counts two orphans instead of one: the destination path inherits the bug. |
| F13: two uploads to one path | disk, pg | I2, default store only | bug of main (1 and 3). Same count as on main. Clean on the destination. |
| F14: upload racing a delete | disk, pg (and s3 on main) | I2 | bugs of main (1 and 2). Which request wins each of the 20 races varies from run to run. On the destination, an upload that loses (400 after its object was written) leaves that object behind, which is bug 2 again: one of 20 on disk and on pg in this run, none on s3, none in the earlier runs. Every object a delete removes from the destination is swept; on a disk or postgres default store none is (bug 1). |
| F32: a dead destination does not hold back the others | disk, pg | I2, default store only | every assertion of the scenario holds; the three objects it deletes from the disk/postgres default store are left by bug 1. Passes on s3. |
| F29: download shape | all | none | `HEAD` on a presigning destination: the server answers 307 and the store refuses the presigned GET URL with 403. Documented limitation. Every other assertion holds: 307 to the destination, signed for the URL's day, `Range` honoured (206), a three-day-old URL keeps its day, an eight-day-old URL is refused, `PRESIGN=0` is proxied and answers `HEAD` with 200. |
| F31: a destination name pointed at another bucket | all | I1, I2, I3 | the operator error the design declares unsupported, run on purpose. Old files answer 404; deleting one removes its queue row while the object stays in the original bucket; nothing is written to the default store. |

No scenario fails on the patch for a reason that is not in this table, and no
scenario that passes on main fails on the patch except F29's `HEAD` (on main,
F29 only records what main does: 200 on disk/postgres, 403 on its own
presigned S3 URLs).

### What the patch-only scenarios showed

- **F17** an app's destination changes while an upload is in flight: the
  upload finishes in the destination it started with (marker and object
  agree), and the next one lands in the new destination.
- **F18** an app moved A → B → A: every file stays readable from both nodes,
  and each is deleted from the store it was written to.
- **F19** a stream that crosses a change of the app's destination is intact:
  stream bytes do not use destinations.
- **F20** the table refuses a malformed name; a well-formed name no node has
  gives 500 and writes nothing.
- **F21** the assignment still applies after the database connections that
  would carry a notification are killed: nothing depends on `NOTIFY`.
- **F23** two nodes share a destination (one writes, the other serves and
  deletes). A third node without it answers 500 on write and on read, never
  writes to its default store, and its sweeper, left alone for 10 s, does not
  claim the destination's row.
- **F24** a node that lists a destination without its bucket or keys, with an
  invalid name or with a malformed endpoint refuses to boot, names the
  variable, and does not echo a secret key.
- **F25** a destination removed from the environment while it holds files:
  reads and uploads answer 500, deletions are accepted and queued, nothing is
  written to the default store, and once the destination is back the queued
  objects are removed and the surviving file is readable.
- **F26** rolling the three nodes back to the main binary on the same
  database: main ignores `rust_app_storage` and writes to its default store,
  answers 404 for files in a destination, and its sweeper leaves the
  destination's rows and objects alone. Back on the patch everything is
  readable again, the two queued deletions are carried out, and the file main
  wrote is still served.
- **F27** two destinations whose buckets have the same name on different
  endpoints do not mix.
- **F28** the admin SDK and the CLI upload, list and download through a
  destination without change.
- **F30** on a presigning S3 node with destinations, `$files.url` of every app
  becomes a `/storage/serve` URL that redirects (documented change).
- **F32** with a destination down and its rows the oldest in the queue, the
  default store and the other destination are swept in the same cycle; the
  dead one's rows wait, and go once it is back. A mutation of the sweeper that
  aborts the cycle on the first error makes the unit test of this fail.
- **F33** a destination that accepts connections and never answers, with 40
  due rows: rows queued for the default store and for the next destination
  after that pass began are swept 33 s later (the 30 s wait plus the next
  pass), on the three profiles. Rows already due when the pass begins do not
  wait at all (unit test).
- **F34** the same HTML file read from the default store and from a
  destination: the node's answer carries `Content-Security-Policy: sandbox`,
  `nosniff` and `Access-Control-Allow-Origin: *`; the bucket's answer after
  the redirect carries none of them, as documented.
- **F35** (s3 profile) a presigning S3 node without `S3_DESTINATIONS`, beside
  nodes that have them: for a file in a destination it hands out a URL of its
  default bucket and the store answers 404 `NoSuchKey`, as documented.

## What a review of the patch found

After the first full run, the patch was reviewed adversarially by a reader who
had only the specification, the diff and this lab. The verdict was "approve
with corrections": no data loss, no silent fallback to the default store, and
no change for a node without `S3_DESTINATIONS`. Nine findings and eight nits;
what was done about each:

| Finding | Outcome |
|---|---|
| A file in a destination is answered by the bucket, without the server's permissive CORS headers; the documentation did not say so | documented: the bucket needs a CORS rule for apps that read bytes from a script, `PRESIGN=0` is the alternative (F34 measures the headers) |
| A destination that accepts connections and never answers held the whole sweeper: 17 of its rows delayed the default store and the next destination by 633 s | fixed: all stores are swept at the same time, a destination gets 30 s per delete, and the first unanswered delete gives up the rest of that destination's batch. The same scenario now takes 35 s, of which 30 are the wait itself (F33) |
| A presigning S3 node without destinations answers 404, not 500, for a file in a destination | documented (F35) |
| `delete_blob` stopped deleting a disk blob when the database failed the marker lookup; nothing else ever deletes it | fixed: only a marker that names an unknown destination stops the delete |
| Destinations `x` and `x_public` both read `S3_DEST_X_PUBLIC_ENDPOINT`, and the boot accepted it | fixed: the boot fails and names the variable |
| Two clauses had no test that would notice their removal (a destination scope adopting unmarked rows; a database error read as "no assignment"); a new test left rows behind that broke an older test on the next run | fixed: two tests that fail under each mutation; the tests that record an S3 marker run in a transaction nobody commits |
| An upload error sent the destination's endpoint and bucket to the client | fixed for destinations (generic message, detail in the log). The default S3 store does the same on main and was left alone |
| The S3 client follows redirects sent by an endpoint | not changed: main does, and an endpoint is operator configuration (LIMITATIONS.md) |
| The redirect loses the `Content-Security-Policy: sandbox` and `nosniff` headers; `docs/PARITY.md` was out of date | documented, and the three sentences of `PARITY.md` updated |
| Nits | diff size stated with real numbers; the test registry moved to `test_support.rs`; `Destination` is `pub(crate)`; the count of removed files is logged even when one store fails; `BASE_URL` and `SERVER_SECRET` are named for presigning S3 nodes; one line in `docs/CLOUDFLARE.md` |

The review also ran twelve mutations of the patch against its tests. The two
that survived everything (the ones in the table) are now killed, each by one
unit test.

What the review attacked and did not break: moving an app between
destinations with files in each; a deleted app and the sweeper; streams
across a change; rollback to main and back; malformed rows and missing
credentials; SSRF and injection through the table (it holds a validated name
and no SQL is built from it); and the claim query, checked against 471,000
markers on Postgres 17 and 18 to claim exactly main's set for the default
store and nothing unmarked for a destination.

## Sweeper claim at volume

Postgres 18.6; 1,000,500 owner markers (900,000 disk, 80,000 and 20,000 in two
destinations, 500 in an S3 bucket); about 205,000 queue rows, 105,726 due;
batch of 1000; warm cache; `EXPLAIN (ANALYZE, BUFFERS)`.

| Claim | Custom plan | Generic plan |
|---|---|---|
| main, disk node | 57.5 ms | 65.6 ms |
| patch, default scope of a disk node | 53.4 ms | 70.6 ms |
| patch, destination with 8% of the markers | 99.9 ms | not measured |
| patch, destination with 2% of the markers | 65.2 ms | 266 ms |
| patch, destination with no files | 26.7 ms | 376 ms |
| main, postgres node with nothing to claim | 334 ms | 326 ms |
| patch, default scope of a postgres node with nothing to claim | 305 ms | not measured |
| main / patch, S3 bucket with 500 markers | 322 / 297 ms | not measured |

- For the default scope the patch claims exactly the set main claims (same
  md5 of the claimed ids with the limit lifted) for disk, postgres, an S3
  bucket and an S3 bucket named like a destination, with and without S3
  markers in the database.
- A destination scope claims only rows whose marker names it: never an
  unmarked row, nothing for an empty name.
- A destination scope scans the marker table (12,451 pages, about 27 ms) when
  the destination is a minority, the same shape main has today for a minority
  store. Once per node, per destination, per sweep interval.
- Not in the patch: a partial index `(bucket, app_id, location_id) WHERE
  backend = 'destination'` (8.5 MB for 100,000 markers) takes the 2% scope to
  43.9 ms and the empty one to 0.1 ms.
- The two lookups added to request paths: the app's row 0.03 ms (0.16 ms when
  there is none); a blob's marker 0.04 to 0.06 ms.

## Latency

200 sequential 100 kB files per target, upload through node1 and download
through node2 (`results/bench-*.tsv`), milliseconds, everything on one host.

| Binary | Default store | Target | Upload p50 / p95 | Download p50 / p95 |
|---|---|---|---|---|
| main | disk | default | 8.8 / 11.9 | 1.5 / 2.0 |
| patch | disk | default | 8.6 / 10.7 | 2.0 / 2.7 |
| patch | disk | destination, redirect | 16.3 / 19.8 | 2.4 / 3.1 |
| patch | disk | destination, proxied | 13.9 / 17.4 | 2.9 / 3.7 |
| main | s3 | default (presigned URL in `$files.url`) | 13.1 / 15.4 | 0.9 / 1.3 |
| patch | s3 | default (now via redirect) | 16.4 / 23.7 | 2.4 / 3.7 |
| patch | s3 | destination, redirect | 18.3 / 25.8 | 2.6 / 3.5 |
| patch | s3 | destination, proxied | 15.2 / 18.1 | 2.9 / 4.1 |

The s3 rows of the patch were slower in this run than in the one before the
review (upload p50 13.9 ms then). Repeating the s3 benchmark twice right
after gave upload p50 13.9 and 14.8 ms on main against 14.2 and 14.8 ms on
the patch for the default store, so the 16.4 above is the machine, not the
code; the table keeps the numbers of the full run.

For an app without a row, upload and download are within noise of main. The
visible cost is the extra hop on a presigning S3 node that gains
destinations: 0.9 → 1.9 to 2.4 ms here, where every hop is local. Over a real
network it is one more round trip to the server per download.

## Memory

F03: four concurrent 90 MB uploads through a node capped at 1 GiB. All
succeed and the node is never OOM-killed, on both binaries and every store.
Peak of the node's cgroup (`memory.peak`, which includes page cache): main
912 MiB (disk), 775 (s3), 1024 (pg); patch 980, 932 and 778 for the
destination and 1024, 793 and 1024 for the default store. The numbers sit at
the cap on both binaries; they show that the destination path buffers like
the S3 path it copies, not a precise difference.
