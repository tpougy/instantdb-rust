# Limitations

What the patch does not do, what was not tested, and what stays fragile.

## Not in scope (unchanged from main)

| Limit | Effect |
|---|---|
| 100 MB body limit on uploads | a larger file is refused, with or without the patch |
| Uploads are buffered, not streamed | each upload holds about twice its size in memory while it is sent to S3; scenario F03 measured the peak for four concurrent 90 MB uploads on a node capped at 1 GiB |
| No `Range` on `/storage/serve` | with presigning on, the client talks to the store and seeking works; with `PRESIGN=0` the node returns the whole object |
| The per-app size limit counts `$files` rows wherever the bytes are | an app in a destination is still subject to it |
| 300 s timeout of the S3 HTTP client | a slow PUT of a large file can hit it |
| Stream bytes (`$streams`) | always use the node's default backend |

## Limits of the design

- **Environment and database must agree, and nothing checks it at boot.** A
  row naming a destination that a node does not have shows up as a 500 on the
  first upload or read through that node (scenarios F23, F24, F25).
- **Every node must define the same destinations.** A mixed fleet is safe (no
  wrong-store write, no wrong-store delete) but not functional.
- **A destination name must keep pointing at the same bucket.** Pointing it at
  another bucket makes the files already written unreadable, and their
  deletion is acknowledged by the new bucket without deleting anything
  (scenario F31, recorded as a failure on purpose).
- **No guard against removing a destination that still has files.** Its files
  answer 500 and its sweep rows wait until the destination is back.
- **Adding or changing a destination needs a restart** of every node. Only the
  per-app assignment is live.
- **`x` and `x_public` cannot both be destinations**: they would share
  `S3_DEST_X_PUBLIC_ENDPOINT`. The node refuses to boot.
- **`HEAD` on a file of a presigning destination is refused by the store**
  (the redirect keeps the method; the presigned URL is for `GET`).
- **After the redirect the response is the bucket's, not the server's.** The
  server's permissive CORS headers, its `Content-Security-Policy: sandbox`
  and `nosniff` are not on it (scenario F34). An app that reads file bytes
  from a script needs a CORS rule on the bucket that allows any origin: after
  a cross-origin redirect a browser sends `Origin: null`. This is read from
  the Fetch standard and from the headers measured here; no browser ran in
  the lab. `PRESIGN=0` keeps the node serving the bytes.
- **A presigning S3 node that sets no destinations** (a mixed fleet, an older
  build) hands out `$files.url` for its default bucket without looking at the
  marker: for a file in a destination the store answers 404, not the 500 a
  disk or postgres node gives (scenario F35).
- **On a presigning S3 node, setting destinations makes downloads depend on
  the server**: `BASE_URL` must be reachable by clients and `SERVER_SECRET`
  shared by the nodes, which the direct presigned URLs did not need.
- **A destination that accepts connections and never answers holds a sweeper
  pass for 30 s.** Rows of the other stores that become due during that time
  are swept when the pass ends (scenario F33: 33 s with a 1 s sweep
  interval). Several silent destinations at once were not measured.
- **A serve URL is accepted for eight calendar days and the presigned URL it
  redirects to is valid for seven**: on the last day the server answers 307
  to a URL the store already refuses.
- **Upload errors of the default S3 store still name its endpoint and
  bucket** to the client, as on main. Only the destination path was changed.
- **The S3 client follows redirects** sent by an endpoint (on main too). An
  endpoint is operator configuration; the patch adds more of them.
- **One extra round trip per download** for files in a presigning destination,
  and for every file of a presigning S3 node once it has destinations.
- **The claim of a destination scope scans the marker table** when the
  destination holds a small share of the markers, like main's claim does for a
  minority S3 bucket. A partial index removes it; it was measured and left out
  of the patch (FINDINGS.md).

## Bugs of main that the patch inherits

The destination write path repeats the default path's sequence (store the
blob, then run the transaction), so an upload whose transaction fails leaves
an object with a marker and no queue row in the destination as well. See
MAIN-BUGS.md (B2). With a paid store this is no longer only disk space.

## Not tested

- No real cloud store. RustFS and MinIO only; no Cloudflare R2, no AWS S3.
  Region `auto`, virtual-hosted addressing against a real provider and
  provider-specific presign rules were exercised only by unit tests of the
  signer.
- The Worker (wasm) build compiles from the patch tree; it was not run under
  `wrangler dev`, and destinations were not exercised there. Its HTTP client
  has no timeout of its own, so the 30 s limit on a destination's delete
  rests on the runtime's timers there.
- No browser: CORS and `Origin: null` after the redirect are read from the
  standard, not observed.
- No load test beyond the latency benchmark (sequential, 100 kB files).
- Postgres 17 ran the unit suite, the e2e scripts and a subset of the
  scenarios; the full scenario matrix ran on Postgres 18 only.

- **A destination that answers slowly still delays the next pass.** The 30 s
  limit is per delete, not per pass: a destination that answers each delete
  just inside it could hold a full batch for about 30 minutes (computed, not
  measured), and the other stores' next pass waits for it.
- **One object whose delete never answers can block its destination's queue.**
  The batch is claimed oldest first and stays claimed as a whole when a delete
  fails, so with more than 1000 due rows the same batch comes back every pass
  (reproduced with 1100 rows: 0 removed). `main` has the same rule for any
  failing delete; here the threshold is 30 s instead of the client's 300 s.
- **F14 is a race.** A re-run with binaries built from scratch gave the same
  result for every scenario except F14 on the `s3` profile, which failed that
  time (an orphan in the default bucket, main's bug 2): count it as
  intermittent on every profile.
