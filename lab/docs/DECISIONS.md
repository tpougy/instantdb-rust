# Design decisions

What the patch on `storage-destinations` does, why it has this shape, and the
strongest alternatives that were turned down, with what each did better.

## The design in one paragraph

A node can know extra S3 stores by name (`S3_DESTINATIONS`, `S3_DEST_<NAME>_*`).
One table, `rust_app_storage(app_id, destination)`, sends one app's new
uploads to one of those names. The row is read on every upload, so a change
needs no restart and no cache invalidation. Each blob already had an owner
marker in `rust_file_backends`; a blob in a destination gets
`backend = 'destination'` and the name in `bucket`. Everything after the write
follows the marker: delete, the sweeper, and `/storage/serve`, which answers
with a redirect to a presigned URL of the destination (or proxies the bytes
when the destination has `PRESIGN=0`). A node that meets a name it does not
have answers 500. It never falls back to its default store.

## Why these choices

| Choice | Reason |
|---|---|
| Endpoints and keys in the environment, only the name in the table | SQL access cannot make the server send signed requests to a new host. The S3 client follows redirects and is not behind the SSRF guard that webhooks use. Keys were going to be in the environment in any case. |
| The row is read on each upload (one primary-key lookup) | No cache, no `NOTIFY`, no TTL, nothing to invalidate on the other nodes. Measured at 0.02 to 0.2 ms on a table of 200 rows next to a marker table of 1,000,000 rows. |
| The marker, not the app's current row, decides reads and deletes | An app can be moved A → B → A and every file stays readable and is deleted from the store it was written to. The row can even be deleted: old files still work. |
| Reuse `rust_file_backends.bucket` for the destination name | No new column, no migration of existing rows, and a binary without the patch ignores the rows: its claim compares `backend` with `disk`, `postgres` or `s3` and never matches `destination`. Rolling back is safe (scenario F26). |
| `$files.url` stays a `/storage/serve` URL, which redirects | The query path builds `$files.url` without touching the database per file. Resolving the destination there would need a join per page of results. The redirect moves that lookup to the moment a file is fetched. |
| The presigned URL is signed for the day in the serve URL | Two requests on the same day get the same redirect target (cacheable), and a serve URL cannot be used to mint presigned URLs that outlive it. |
| An unknown destination is a 500, never a fallback | A fallback would write a tenant's files to the wrong store, silently, on any node that was deployed without the variables. |
| One sweeper claim per store, all stores swept at the same time | A store that is down keeps only its own rows queued. With a single claim ordered by age, the oldest rows of a dead destination filled every batch and nothing else was swept. With one store after the other, a destination that accepted connections and never answered held the stores after it for the HTTP client's 300 s per 16 files (measured: 633 s for 17 files). |
| 30 s for a destination to answer a delete; the first one that goes unanswered gives up the rest of that destination's batch | A pass waits for every store before the next pass starts, so a silent destination has to be given up on. The batch stays claimed for a retry either way, so the deletes not sent lose nothing. The default store keeps the client's own limit: its behaviour does not change. |
| Static keys only for destinations | Role credentials need a refresh task per destination and make presigning depend on a cached credential. |

## Alternatives that were turned down

### Bucket and endpoint in the table (`rust_app_storage(app_id, bucket, endpoint, region)`)

Better at: a new destination is one `INSERT`; the row explains itself.

Turned down because the credential still has to come from somewhere (the
environment, indexed by host: a named profile with a worse name), because an
endpoint that comes from SQL lets anybody with database access point signed
PUT/GET/DELETE requests at internal hosts, and because the marker would have
to repeat endpoint and bucket per file and compare them as text.

### Two tables: profiles in the database, plus app → profile

Better at: `SELECT * FROM profiles` shows the destinations; a foreign key from
the marker could stop the removal of a destination that still has files (the
chosen design has no such guard: see LIMITATIONS.md); changing a bucket is an
`UPDATE`.

Turned down because the endpoint is again writable by SQL, the keys are still
in the environment (so the two can disagree), and the extra table enables no
operation without a restart.

### A new column in `rust_file_backends`

Better at: the model is explicit (`backend = 's3'`, `destination = 'x'`), and
`bucket` keeps its meaning.

Turned down because it changes the shape of a table the unpatched binary
writes to, and makes rollback a question instead of a non-event.

### Resolve the destination when building `$files.url` (no redirect)

Better at: the client gets the presigned URL directly, one round trip less per
download, and `HEAD` and `Range` go straight to the store.

Turned down because the URL is built for every file of every query result:
it needs either a join per result page or a per-app cache with invalidation
across nodes. This is the strongest alternative; if the extra hop (measured in
FINDINGS.md) matters for a workload, it is the one to revisit.

### A second server instance, with its global backend pointing at the other store

Better at: no patch at all.

Turned down because it doubles the processes and databases to run for what is
a per-app setting.

## Decisions taken while implementing

- Destinations are kept in a `BTreeMap`, so the sweeper visits them in a
  stable order.
- `delete_blob` deletes nothing when the marker names a destination this node
  does not have: the default store is not a substitute, and the queued row
  lets a node that has the destination remove the object later (scenario
  F25). When the marker cannot be read at all (a database error), it goes on
  to the default store, as the unpatched server does: the sweeper never
  removes disk or postgres blobs, so stopping there would leave the blob for
  good, and a key that lives in a destination does not exist in the default
  store. The first version returned in both cases; a review caught it.
- A failed upload to a destination answers a generic message. The S3 client's
  errors carry the endpoint and the bucket (and the account, with some
  providers); for the default store that is what the unpatched server already
  sends, and it was left alone.
- Two listed names that would read the same variable (`x` and `x_public`:
  `S3_DEST_X_PUBLIC_ENDPOINT`) fail the boot. It is the only such pair the
  existing suffixes allow.
- `/storage/serve` validates the location id before the lookup, so a malformed
  id is now a 400 from this route, not a 404.
- The lab boots nodes without `SERVER_SECRET` (see MAIN-BUGS.md, BM-01).
- `HEAD /storage/serve/...` for a presigning destination is documented, not
  handled: the redirect keeps the method and the presigned URL is for `GET`,
  so the store refuses it. The default S3 backend of the unpatched server
  behaves the same way for its presigned `$files.url`.
