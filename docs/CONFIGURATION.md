# Configuration

The server is configured entirely through environment variables. Everything
has a default, so the server runs with none of them set against a local
Postgres at `postgres://instant:instant@localhost:5432/instant`.
[`.env.example`](../.env.example) is a commented starting point.

## Core

| var | default | |
|---|---|---|
| `DATABASE_URL` | `postgres://instant:instant@localhost:5432/instant` | any standard Postgres 16–18 with the InstantDB schema applied by `instant-server migrate` (or `scripts/apply-migrations.sh`) |
| `PORT` | `8888` | |
| `BASE_URL` | `http://localhost:$PORT` | the public URL; OAuth redirects and file URLs are built from it |
| `SERVER_SECRET` | generated & persisted | signs storage download URLs. When unset, a random secret is generated on first boot and stored in Postgres, so every node shares it. Set it explicitly to control rotation |
| `PG_POOL_MAX` / `PG_POOL_MIN` | `20` / `2` | Postgres connection pool per node |
| `INSTANT_BUS` | `postgres` | how nodes hear about each other's writes. `postgres` uses `LISTEN/NOTIFY` and supports any number of nodes. `local` keeps the messages inside the process and never issues `LISTEN` or `NOTIFY`: use it for a single node behind a transaction-mode pooler (Cloudflare Hyperdrive, PgBouncer). With `local`, a second node on the same database does not see the first one's writes. `local` also assumes the database may be far away: it skips the boot-time bootstrap once this build has run it and merges a few per-query statements |
| `INSTANT_AUTO_MIGRATE` | off | Cloudflare Worker only: `true` applies the missing database migrations when the node boots ([CLOUDFLARE.md](CLOUDFLARE.md#migrations-on-first-boot)). The native server ignores it: run `instant-server migrate` |

## Storage

| var | default | |
|---|---|---|
| `STORAGE_BACKEND` | `postgres` | where `$files` blobs live: `postgres` (correct across nodes with no extra setup), `disk`, or `s3` (any S3-compatible store) |
| `STORAGE_DIR` | `./storage-data` | blob directory for the `disk` backend |
| `S3_BUCKET` | — | bucket for `STORAGE_BACKEND=s3` (required in that mode) |
| `AWS_REGION` | `us-east-1` | bucket region (`AWS_DEFAULT_REGION` / `S3_REGION` are also read) |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | — | static keys (+ `AWS_SESSION_TOKEN`). When unset, ECS/EKS container credentials or EC2 IMDSv2 are used and refreshed in the background |
| `S3_ENDPOINT` | — | custom endpoint for MinIO, R2 and similar; setting it selects path-style addressing (`S3_FORCE_PATH_STYLE=0\|1` overrides) |
| `S3_PUBLIC_ENDPOINT` | `S3_ENDPOINT` | the endpoint written into presigned URLs (what browsers can reach) |
| `S3_PRESIGN` | `1` | `$files.url` is a 7-day presigned GET, like hosted Instant. `0` proxies downloads through `/storage/serve` instead (private buckets, temporary credentials) |
| `S3_PRESIGN_ACCESS_KEY_ID` / `S3_PRESIGN_SECRET_ACCESS_KEY` | — | optional long-lived keys used only for presigning (temporary role credentials cap a presigned URL's lifetime at the credential's) |
| `S3_DESTINATIONS` | — | comma-separated names of extra S3 stores this node can write to, for [per-app storage destinations](#per-app-storage-destinations). Each name is lowercase letters, digits and `_`, starts with a letter, at most 32 characters. `x` and `x_public` cannot both be listed: they would share `S3_DEST_X_PUBLIC_ENDPOINT` |
| `S3_DEST_<NAME>_BUCKET` | — | bucket of the destination `<name>` (the name in upper case; required for every listed name) |
| `S3_DEST_<NAME>_ACCESS_KEY_ID` / `S3_DEST_<NAME>_SECRET_ACCESS_KEY` | — | the destination's static keys (required: named destinations do not use role credentials) |
| `S3_DEST_<NAME>_ENDPOINT` | — | custom endpoint (R2, MinIO, ...); like `S3_ENDPOINT`, setting it selects path-style addressing (`S3_DEST_<NAME>_FORCE_PATH_STYLE=0\|1` overrides) |
| `S3_DEST_<NAME>_REGION` | `us-east-1` | the destination's region (`auto` on R2) |
| `S3_DEST_<NAME>_PUBLIC_ENDPOINT` | its `ENDPOINT` | the endpoint written into presigned URLs |
| `S3_DEST_<NAME>_PRESIGN` | `1` | `0` serves the destination's files through the node instead of redirecting to a presigned URL |

### Per-app storage destinations

By default every app's `$files` go to `STORAGE_BACKEND`. A node can also know other S3 stores by name, and one app can be sent to one of them with a row in a table, without a restart:

```bash
# once per destination, on every node (needs a restart)
S3_DESTINATIONS=media
S3_DEST_MEDIA_BUCKET=my-bucket
S3_DEST_MEDIA_ENDPOINT=https://<account>.r2.cloudflarestorage.com
S3_DEST_MEDIA_REGION=auto
S3_DEST_MEDIA_ACCESS_KEY_ID=...
S3_DEST_MEDIA_SECRET_ACCESS_KEY=...
```

```sql
-- per app, any time: new uploads of this app go to `media`
INSERT INTO rust_app_storage (app_id, destination) VALUES ('<app-id>', 'media')
ON CONFLICT (app_id) DO UPDATE SET destination = EXCLUDED.destination;

-- back to the default store
DELETE FROM rust_app_storage WHERE app_id = '<app-id>';
```

- The table holds only the name. Endpoints and keys stay in the environment, so SQL access cannot point the server at a new host. The row is read on each upload: a change applies to the next upload on every node.
- **The row only decides where new files are written.** Reads, deletes and the storage sweeper follow where each file was written (its `rust_file_backends` marker), so an app can be moved between destinations, or back to the default, and its older files stay readable and are deleted from the right store.
- **Every node must define the same destinations.** A node asked to store an upload for an app assigned to a destination it does not have, or to serve through `/storage/serve` a file written to one, answers 500 (`storage destination is not configured on this server`); it never falls back to its default store, and its sweeper leaves that destination's rows alone. One case gets no 500: a node with `STORAGE_BACKEND=s3` and presigning that sets no `S3_DESTINATIONS` at all (or runs an older build) hands out `$files.url` as a presigned URL of its default bucket without looking at where the file is, and for a file in a destination the store answers 404. Do not point an existing name at another bucket: the files already written would no longer be found.
- A failed upload to a destination answers 500 `upload to the storage destination failed`. The store's own error, which names its endpoint and bucket, goes to the node's log.
- `$files.url` of a file in a destination is a `/storage/serve` URL that redirects (307) to a presigned URL of the destination, signed for the day the `/storage/serve` URL was signed, so the 7-day lifetime does not grow. The presigned URL is for `GET`: a `HEAD` request that follows the redirect is refused by the store. With `S3_DEST_<NAME>_PRESIGN=0` the node fetches the object and serves it itself.
- **CORS.** After the redirect the bytes come from the destination's bucket, not from this server, so the server's permissive CORS headers no longer apply. `<img>` and `<video>` are not affected. If an app reads file bytes from a script (`fetch`, `XMLHttpRequest`, a canvas), give the bucket a CORS rule that allows `GET` and `HEAD` from any origin (`*`): under the Fetch standard a browser sends `Origin: null` after a cross-origin redirect, so a rule that lists the app's origin does not match. Where the bucket's CORS cannot be opened, `S3_DEST_<NAME>_PRESIGN=0` keeps the node serving the bytes.
- The `Content-Security-Policy: sandbox` and `nosniff` headers are on what the node serves. A redirected download carries the headers of the store instead, as with the presigned URLs of the `s3` backend: an uploaded `text/html` file opens in the origin of the destination's `PUBLIC_ENDPOINT`, so keep that off the app's own site.
- On a node with `STORAGE_BACKEND=s3` and presigning, setting `S3_DESTINATIONS` makes `$files.url` of every app a `/storage/serve` URL that redirects to the presigned one, instead of the presigned URL itself. Downloads then depend on what `/storage/serve` depends on (a `BASE_URL` clients can reach, and one `SERVER_SECRET` for all nodes), and the CORS note above applies to the default bucket too (`S3_PRESIGN=0` is the alternative there).
- Stream bytes (`$streams`) are not `$files` and always use `STORAGE_BACKEND`.
- The sweeper cleans every store at the same time, each on its own: a destination that is down keeps only its own files queued. A delete a destination does not answer within 30 seconds is given up, along with the rest of that destination's batch, and retried on a later pass: a destination that went silent makes a pass 30 seconds longer and cannot stall it.
- Which destinations hold files: `SELECT bucket AS destination, count(*) FROM rust_file_backends WHERE backend = 'destination' GROUP BY 1;`

## Email

Magic-code and invite emails.

| var | default | |
|---|---|---|
| `EMAIL_PROVIDER` | `log` | `log` prints codes to the server log; `cloudflare`, `postmark`, or `smtp` deliver real email. An unknown value or missing credentials logs a warning and falls back to `log` |
| `CLOUDFLARE_ACCOUNT_ID` | — | required for `EMAIL_PROVIDER=cloudflare` |
| `CLOUDFLARE_API_TOKEN` | — | API token with Email Sending permission |
| `POSTMARK_SERVER_TOKEN` / `POSTMARK_TOKEN` | — | Postmark Messages API server token for `EMAIL_PROVIDER=postmark`. `POSTMARK_SERVER_TOKEN` wins when both are set; legacy's `POSTMARK_TOKEN` is also accepted |
| `SMTP_HOST` | — | relay hostname for `EMAIL_PROVIDER=smtp` (required) |
| `SMTP_PORT` | `587` / `465` / `25` | relay port. Defaults to `587` for STARTTLS, `465` for implicit TLS, and `25` for `SMTP_TLS=none` |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | — | optional SMTP AUTH credentials; set both or neither |
| `SMTP_TLS` | `starttls` | `starttls` requires STARTTLS before authenticating, `implicit` starts in TLS (typically port 465), and `none` is plaintext for a trusted local relay only |
| `INSTANT_APP_EMAIL_SENDER_EMAIL` | `verify@auth-pm.instantdb.com` | default From address; set it to a sender on your verified domain. A per-app custom sender is used only when its `app_email_verifications` row is verified |

All providers use the same magic-code and invite templates. Postmark requests
follow the legacy wire shape (`From`, `To`, `ReplyTo`, `Subject`, `HTMLBody`,
`MessageStream: "outbound"`), and SMTP messages carry the same From/To/Reply-To
and HTML body.

## Dashboard and accounts

These only matter if you run the self-hosted Instant dashboard or use
`instant-cli login`.

| var | default | |
|---|---|---|
| `INSTANT_DASHBOARD_URL` | `http://localhost:3000` | the dashboard's origin: the Platform OAuth consent screen and the Google login redirect target |
| `INSTANT_DASHBOARD_GOOGLE_OAUTH_CLIENT_ID` / `_SECRET` | — | Google OAuth client for dashboard login. Unset leaves Google login unconfigured (magic codes still work) |
| `INSTANT_DASHBOARD_SIGNUP_MODE` | `open` | who can sign up: `open` (anyone), `restricted` (existing users plus the allow-list), `closed` (existing users only) |
| `INSTANT_DASHBOARD_ALLOWED_EMAILS` | — | comma-separated emails admitted under `restricted` |
| `INSTANT_SUPERUSER_EMAIL` | — | the dashboard user treated as the operator (`GET /dash/check-admin`) |
| `INSTANT_PAID_FEATURES_FREE` | `false` | like hosted Instant, app and org members added after the free-teams cutoff need a paid plan, which doesn't exist here; `true` admits every member. Owners and earlier members are always admitted |
| `INSTANT_EPHEMERAL_APPS` | on | `off` refuses the unauthenticated `POST /dash/apps/ephemeral` (temporary apps). Turn it off on public deployments |
| `INSTANT_MAX_APPS_PER_USER` | — | apps a dashboard user may own, directly or through their orgs; deleted apps count until purged. Unset: no cap |

## Limits and tuning

| var | default | |
|---|---|---|
| `INSTANT_RATE_LIMITS` | on | `off` disables the per-app token buckets (for load testing) |
| `INSTANT_APP_SIZE_LIMIT_MB` | — | per-app cap on stored data (triples + files). An app over it can still delete, but writes, uploads and stream appends are refused until it's back under. Unset: no cap |
| `INSTANT_QUERY_TIMEOUT_SECS` | `30` | statement timeout for transactions and admin queries |
| `INSTANT_REFRESH_CONCURRENCY` | `8` | concurrent query recomputations per app refresh batch |
| `INSTANT_MAX_QUEUED_MESSAGES` | `10000` | outgoing messages a session may queue before it's disconnected as a slow consumer |

## Background jobs

| var | default | |
|---|---|---|
| `INSTANT_INDEXING_BATCH_SIZE` | `1000` | triples an indexing job (index / unique / type check / required) rewrites per step; the job is released between steps so large attributes never hold a long lock |
| `INSTANT_INDEXING_SWEEP_SECS` | `60` | how often each node picks up indexing jobs nobody is driving (from a node that died, or blocked by a conflicting job) |
| `INSTANT_INDEXING_STALE_SECS` | `600` | an indexing job with no progress for this long is treated as orphaned and reclaimed |
| `INSTANT_SIZE_COLLECT_SECS` | `60` | how often per-app sizes are rolled up and the size cap re-checked |
| `INSTANT_HARD_DELETE_GRACE_HOURS` / `_SWEEP_SECS` | `48` / `3600` | deleted apps and attributes can be restored for this long; then the sweeper purges their data |
| `INSTANT_STORAGE_SWEEP_GRACE_HOURS` / `_SWEEP_SECS` | `768` / `3600` | how long `$files` deletions (including a hard-deleted app's files) stay in `app_files_to_sweep` for the backup window before the storage sweeper removes their S3 objects, and how often it runs. Legacy's grace is 32 days |

## OAuth clients (per app)

Per-client settings live in the OAuth client's `meta` object (dashboard, or
`POST /dash/apps/:app_id/oauth_clients/:id` with `{"meta": {...}}`, which
deep-merges).

| meta key | default | |
|---|---|---|
| `allowUnverifiedEmail` | `false` | trust the provider's `email` claim without `email_verified: true`. Off, the redirect login refuses a user without a verified email (`?error=Missing user info`, as the original server does) and `signInWithIdToken` signs them in without an email. On, both keep the email; the redirect login only for an id_token whose `iss` is exactly the discovery document's `issuer`, and never for a multi-tenant Microsoft Entra authority. For providers that never send `email_verified`, such as Microsoft Entra ID |

Only turn `allowUnverifiedEmail` on for a provider whose users can't choose
their own email. For Microsoft Entra ID that means a **single-tenant**
discovery endpoint (`https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration`),
never `common`, `organizations` or `consumers`: through a multi-tenant
authority anyone's tenant (or anyone's personal account) can carry any email
and sign in as its owner ("nOAuth"). The redirect login ignores the flag for
those authorities (the `{tenantid}` issuer template, a `common` /
`organizations` / `consumers` endpoint, or the personal-account tenant
`9188040d-6c67-4c5b-b112-36a304b66dad`). `signInWithIdToken` has no such
guard: `common` and `organizations` tokens already fail its `iss` check, but a
`consumers` client with the flag on would trust personal accounts' emails, so
keep the endpoint single-tenant. Users are matched by email, so a trusted
unverified email signs into the existing account that has it.

## Testing only

Never set these in production.

| var | default | |
|---|---|---|
| `INSTANT_WEBHOOK_ALLOW_INSECURE` | `false` | lets webhooks target `http://` and private hosts |
| `INSTANT_OAUTH_ALLOW_PRIVATE` | `false` | lets OIDC discovery / token / userinfo / JWKS fetches reach private addresses (mock providers on localhost) |
