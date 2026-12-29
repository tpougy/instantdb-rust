//! Blob storage behind a backend seam + signed download URLs.
//!
//! Backends (STORAGE_BACKEND env):
//! - "postgres" (default): blobs in the rust_blobs table — multi-node correct
//!   with zero extra infrastructure; any node can serve any file.
//! - "disk": local filesystem under STORAGE_DIR — single-node setups, or a
//!   shared/NFS mount.
//! - "s3": any S3-compatible store (AWS, R2, MinIO) via `crate::s3`, using
//!   legacy's exact object-key layout (`app-id/bin/location-id`) so a bucket
//!   written by the legacy server is served as-is. `$files.url` is a
//!   presigned GET like legacy (day-bucketed signing instant, 7-day ttl);
//!   `S3_PRESIGN=0` proxies through `/storage/serve` instead. S3 has no
//!   append, so live stream bytes are spooled through the postgres table and
//!   moved to S3 once the stream is done (legacy likewise flushes finished
//!   streams to S3). Deletes are synchronous, but a periodic sweeper still
//!   drains `app_files_to_sweep` (migration 52's trigger queue) after the
//!   legacy 32-day backup grace, covering hard-deleted apps and missed
//!   deletes. Every written location-id is recorded in `rust_file_backends`
//!   so each node's sweeper only claims rows for its own backend/bucket.
//!
//! Named destinations: `S3_DESTINATIONS` lists extra S3 stores this node can
//! reach, each configured by `S3_DEST_<NAME>_*`. A row in `rust_app_storage`
//! (written by the operator, with SQL) sends the new `$files` blobs of one
//! app to one of them; an app without a row uses the backend above. The
//! table holds only the name: endpoints and keys never leave the
//! environment. A blob written to a destination is recorded in
//! `rust_file_backends` as backend `destination`, bucket = the name, and
//! reads, deletes and the sweeper follow that marker, not the app's current
//! row, so reassigning an app never strands the files it already has.
//! Stream bytes always stay in the backend above.
//!
//! `/storage/serve/...` URLs are HMAC-signed with SERVER_SECRET and
//! day-bucketed like legacy's presigned URLs so browser caches can reuse them.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use instant_core::error::{InstantError, Result};
use sha2::Sha256;
use sqlx::Row;
use uuid::Uuid;

use crate::s3::{S3Client, S3Config};
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    Postgres,
    Disk,
    S3,
}

impl Backend {
    pub fn as_str(self) -> &'static str {
        match self {
            Backend::Postgres => "postgres",
            Backend::Disk => "disk",
            Backend::S3 => "s3",
        }
    }
}

pub fn backend() -> Backend {
    match std::env::var("STORAGE_BACKEND").as_deref() {
        Ok("disk") => Backend::Disk,
        Ok("s3") => Backend::S3,
        _ => Backend::Postgres,
    }
}

/// The store a new blob belongs to. S3 is scoped by bucket as well as backend,
/// because one database can be shared by nodes pointing at different buckets
/// (the same reason every node runs its own sweeper).
pub(crate) fn current_owner() -> Result<(&'static str, String)> {
    let backend = backend();
    let bucket = if backend == Backend::S3 {
        s3_client()?.cfg.bucket.clone()
    } else {
        String::new()
    };
    Ok((backend.as_str(), bucket))
}

/// Remember which store a location-id was written to. `app_files_to_sweep`
/// rows are created by a database trigger that cannot know the blob backend,
/// so the sweeper joins this marker before claiming a row. Without it a
/// non-S3 node sharing the database can delete an S3 row (and its file row)
/// while the object survives in the bucket.
pub(crate) async fn record_blob_owner(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
    backend: &str,
    bucket: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO rust_file_backends (app_id, location_id, backend, bucket)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (app_id, location_id)
         DO UPDATE SET backend = EXCLUDED.backend, bucket = EXCLUDED.bucket",
    )
    .bind(app_id)
    .bind(location_id)
    .bind(backend)
    .bind(bucket)
    .execute(&state.pool)
    .await
    .map_err(InstantError::from)?;
    Ok(())
}

/// Associate a blob with this node's store before writing it, so a triple
/// delete racing the upload can never queue a row without an owner.
pub(crate) async fn remember_blob_owner(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
) -> Result<()> {
    let (backend, bucket) = current_owner()?;
    record_blob_owner(state, app_id, location_id, backend, &bucket).await
}

/// Legacy S3 object metadata defaults (`instant.util.s3`): every stored blob
/// carries a content type and disposition, and so does its `$files` row.
pub const DEFAULT_CONTENT_TYPE: &str = "application/octet-stream";
pub const DEFAULT_CONTENT_DISPOSITION: &str = "inline";

/// Headers stored alongside a blob (S3 object metadata; the other backends
/// keep them on the `$files` row only).
#[derive(Debug, Clone)]
pub struct BlobMeta {
    pub content_type: String,
    pub content_disposition: String,
}

impl Default for BlobMeta {
    fn default() -> Self {
        BlobMeta {
            content_type: DEFAULT_CONTENT_TYPE.into(),
            content_disposition: DEFAULT_CONTENT_DISPOSITION.into(),
        }
    }
}

static S3: OnceLock<Arc<S3Client>> = OnceLock::new();

/// `rust_file_backends.backend` of a blob written to a named destination;
/// `bucket` then holds the destination's name, not a bucket. A value of its
/// own (rather than `s3`) so a node without named destinations, or an older
/// build, never mistakes these rows for its default bucket's.
pub(crate) const DESTINATION: &str = "destination";

/// An S3 store configured on this node under a name (`S3_DEST_<NAME>_*`).
pub(crate) struct Destination {
    pub(crate) name: String,
    cfg: S3Config,
    keys: (String, String),
    client: OnceLock<Arc<S3Client>>,
}

impl Destination {
    /// The destination's client, built on first use and shared by every app
    /// assigned to it.
    pub(crate) fn client(&self) -> &Arc<S3Client> {
        self.client.get_or_init(|| {
            let (access_key, secret_key) = self.keys.clone();
            Arc::new(S3Client::with_static_keys(
                self.cfg.clone(),
                access_key,
                secret_key,
            ))
        })
    }
}

static DESTINATIONS: OnceLock<BTreeMap<String, Destination>> = OnceLock::new();

/// Named destinations of this node, by name; empty when none is configured.
pub(crate) fn destinations() -> &'static BTreeMap<String, Destination> {
    static NONE: BTreeMap<String, Destination> = BTreeMap::new();
    DESTINATIONS.get().unwrap_or(&NONE)
}

/// Reads `S3_DESTINATIONS` (comma separated names) and each name's
/// `S3_DEST_<NAME>_*` through `var`. A name is what `rust_app_storage` may
/// hold: lowercase, so it maps to exactly one set of variables.
fn load_destinations(
    var: &dyn Fn(&str) -> Option<String>,
) -> anyhow::Result<BTreeMap<String, Destination>> {
    let mut all = BTreeMap::new();
    let list = var("S3_DESTINATIONS").unwrap_or_default();
    for name in list.split(',').map(str::trim).filter(|n| !n.is_empty()) {
        let mut chars = name.chars();
        let valid = name.len() <= 32
            && chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !valid {
            anyhow::bail!("S3_DESTINATIONS: \"{name}\" is not a valid destination name (lowercase letters, digits and _, starting with a letter, at most 32 characters)");
        }
        let cfg = S3Config::for_destination(name, var)?;
        let prefix = format!("S3_DEST_{}_", name.to_ascii_uppercase());
        let key = |k: &str| var(&format!("{prefix}{k}")).filter(|s| !s.is_empty());
        let (Some(access_key), Some(secret_key)) = (key("ACCESS_KEY_ID"), key("SECRET_ACCESS_KEY"))
        else {
            anyhow::bail!("{prefix}ACCESS_KEY_ID and {prefix}SECRET_ACCESS_KEY are required (named destinations use static keys)");
        };
        all.insert(
            name.to_string(),
            Destination {
                name: name.to_string(),
                cfg,
                keys: (access_key, secret_key),
                client: OnceLock::new(),
            },
        );
    }
    // `x`'s PUBLIC_ENDPOINT and `x_public`'s ENDPOINT are one variable
    if let Some(name) = all
        .keys()
        .find(|n| all.contains_key(&format!("{n}_public")))
    {
        anyhow::bail!("S3_DESTINATIONS: \"{name}\" and \"{name}_public\" both read S3_DEST_{}_PUBLIC_ENDPOINT; rename one of them", name.to_ascii_uppercase());
    }
    Ok(all)
}

/// Registers this process's named destinations, read through `var` (the
/// environment at boot). The first call wins.
pub(crate) fn register_destinations(var: &dyn Fn(&str) -> Option<String>) -> anyhow::Result<()> {
    let named = load_destinations(var)?;
    for d in named.values() {
        tracing::info!(
            destination = %d.name,
            bucket = %d.cfg.bucket,
            region = %d.cfg.region,
            endpoint = ?d.cfg.endpoint.as_ref().map(|u| u.as_str()),
            presign = d.cfg.presign,
            "storage destination"
        );
    }
    let _ = DESTINATIONS.set(named);
    Ok(())
}

/// A destination by name. A name this node does not have is an error, never
/// a fallback to the default store: the blob would land (or be looked for)
/// somewhere its marker does not say.
fn destination(name: &str) -> Result<&'static Destination> {
    destinations().get(name).ok_or_else(|| {
        tracing::warn!(destination = %name, "storage destination is not in S3_DESTINATIONS");
        InstantError::internal("storage destination is not configured on this server")
    })
}

/// Where new blobs of `app_id` go: its `rust_app_storage` row, or None for
/// this node's default store. Read on every upload, so an operator's change
/// applies to the next one on every node.
async fn app_destination(state: &AppState, app_id: Uuid) -> Result<Option<&'static Destination>> {
    let row = sqlx::query("SELECT destination FROM rust_app_storage WHERE app_id = $1")
        .bind(app_id)
        .fetch_optional(&state.pool)
        .await?;
    row.map(|r| destination(&r.get::<String, _>("destination")))
        .transpose()
}

/// The name of the destination a blob was written to, by its marker: None
/// for the default store of the node that wrote it (or no marker).
async fn marked_destination(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
) -> Result<Option<String>> {
    check_location_id(location_id)?;
    let row = sqlx::query(
        "SELECT bucket FROM rust_file_backends
          WHERE app_id = $1 AND location_id = $2 AND backend = $3",
    )
    .bind(app_id)
    .bind(location_id)
    .bind(DESTINATION)
    .fetch_optional(&state.pool)
    .await?;
    Ok(row.map(|r| r.get("bucket")))
}

/// Where a blob was written, by its marker: None for this node's default
/// store (or no marker).
pub(crate) async fn blob_destination(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
) -> Result<Option<&'static Destination>> {
    let name = marked_destination(state, app_id, location_id).await?;
    name.map(|n| destination(&n)).transpose()
}

/// Validate the backend configuration at boot (fail fast on a missing bucket
/// or credentials) and warm role-based S3 credentials.
pub fn init_from_env() -> anyhow::Result<()> {
    register_destinations(&|k| std::env::var(k).ok())?;
    if backend() == Backend::S3 {
        let cfg = crate::s3::S3Config::from_env()?;
        tracing::info!(
            bucket = %cfg.bucket,
            region = %cfg.region,
            endpoint = ?cfg.endpoint.as_ref().map(|u| u.as_str()),
            presign = cfg.presign,
            "storage backend: s3"
        );
        let client = Arc::new(S3Client::from_env(cfg));
        tokio::spawn(client.clone().refresh_loop());
        let _ = S3.set(client);
    }
    Ok(())
}

pub fn s3() -> Option<&'static Arc<S3Client>> {
    S3.get()
}

fn s3_client() -> Result<&'static Arc<S3Client>> {
    s3().ok_or_else(|| InstantError::internal("s3 storage backend is not initialized"))
}

pub fn storage_dir() -> PathBuf {
    std::env::var("STORAGE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("./storage-data"))
}

fn check_location_id(location_id: &str) -> Result<()> {
    if location_id.is_empty() || location_id.contains('/') || location_id.contains("..") {
        return Err(InstantError::param_malformed("Malformed location id"));
    }
    Ok(())
}

/// Remove a purged app's blob directory (disk backend).
pub async fn delete_app_dir(app_id: Uuid) {
    let dir = storage_dir().join(app_id.to_string());
    if let Err(e) = tokio::fs::remove_dir_all(&dir).await {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%app_id, error = %e, "hard-delete: blob dir cleanup failed");
        }
    }
}

fn blob_path(app_id: Uuid, location_id: &str) -> Result<PathBuf> {
    check_location_id(location_id)?;
    Ok(storage_dir().join(app_id.to_string()).join(location_id))
}

/// Stream bytes live under this prefix (crate::streams::stream_key); in S3
/// mode they are spooled in postgres while the stream is live.
fn is_stream_key(location_id: &str) -> bool {
    location_id.starts_with("stream-")
}

/// Legacy S3 object key for a blob (`app-id/bin/location-id`).
pub fn object_key(app_id: Uuid, location_id: &str) -> String {
    crate::s3::object_key(app_id, location_id)
}

/// One-time bootstrap for the postgres backend (and the S3 stream spool).
pub async fn ensure_blob_table(pool: &sqlx::PgPool) -> Result<()> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS rust_blobs (
           app_id uuid NOT NULL,
           location_id text NOT NULL,
           data bytea NOT NULL,
           created_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (app_id, location_id))",
    )
    .execute(pool)
    .await
    .map_err(InstantError::from)?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS rust_file_backends (
           app_id uuid NOT NULL,
           location_id text NOT NULL,
           backend text NOT NULL,
           bucket text NOT NULL DEFAULT '',
           created_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (app_id, location_id))",
    )
    .execute(pool)
    .await
    .map_err(InstantError::from)?;
    // Which named destination an app's new blobs go to (no row: the default
    // store). Only the name: endpoints and keys stay in the environment. No
    // foreign key to `apps`, like the other rust_ tables (hard_delete.rs).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS rust_app_storage (
           app_id uuid PRIMARY KEY,
           destination text NOT NULL CHECK (destination ~ '^[a-z][a-z0-9_]{0,31}$'),
           created_at timestamptz NOT NULL DEFAULT now())",
    )
    .execute(pool)
    .await
    .map_err(InstantError::from)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// postgres primitives (the default backend and the S3 stream spool)

async fn pg_put(state: &AppState, app_id: Uuid, location_id: &str, bytes: &[u8]) -> Result<()> {
    sqlx::query(
        "INSERT INTO rust_blobs (app_id, location_id, data) VALUES ($1, $2, $3)
         ON CONFLICT (app_id, location_id) DO UPDATE SET data = $3",
    )
    .bind(app_id)
    .bind(location_id)
    .bind(bytes)
    .execute(&state.pool)
    .await
    .map_err(InstantError::from)?;
    Ok(())
}

async fn pg_get(state: &AppState, app_id: Uuid, location_id: &str) -> Option<Vec<u8>> {
    let row = sqlx::query("SELECT data FROM rust_blobs WHERE app_id = $1 AND location_id = $2")
        .bind(app_id)
        .bind(location_id)
        .fetch_optional(&state.pool)
        .await
        .ok()??;
    Some(row.get::<Vec<u8>, _>("data"))
}

async fn pg_size(state: &AppState, app_id: Uuid, location_id: &str) -> Option<i64> {
    sqlx::query("SELECT length(data) AS n FROM rust_blobs WHERE app_id = $1 AND location_id = $2")
        .bind(app_id)
        .bind(location_id)
        .fetch_optional(&state.pool)
        .await
        .ok()
        .flatten()
        .map(|r| r.get::<i32, _>("n") as i64)
}

async fn pg_delete(state: &AppState, app_id: Uuid, location_id: &str) {
    let _ = sqlx::query("DELETE FROM rust_blobs WHERE app_id = $1 AND location_id = $2")
        .bind(app_id)
        .bind(location_id)
        .execute(&state.pool)
        .await;
}

fn append_offset_error() -> InstantError {
    InstantError::validation_failed(
        "stream",
        "Append offset is past the end of the stream.",
        serde_json::json!([]),
    )
}

/// Bytes of `bytes` that land past `current` when appending at `offset`.
fn new_tail(current: i64, offset: i64, bytes: &[u8]) -> Result<&[u8]> {
    if offset > current {
        return Err(append_offset_error());
    }
    let skip = (current - offset) as usize;
    Ok(if skip < bytes.len() {
        &bytes[skip..]
    } else {
        &[]
    })
}

async fn pg_append(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
    offset: i64,
    bytes: &[u8],
) -> Result<i64> {
    // serialize concurrent appends on the row
    let mut tx = state.pool.begin().await.map_err(InstantError::from)?;
    let row = sqlx::query(
        "SELECT length(data) AS n FROM rust_blobs
         WHERE app_id = $1 AND location_id = $2 FOR UPDATE",
    )
    .bind(app_id)
    .bind(location_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(InstantError::from)?;
    let current = row.map(|r| r.get::<i32, _>("n") as i64).unwrap_or(0);
    let new_bytes = new_tail(current, offset, bytes)?;
    if !new_bytes.is_empty() {
        sqlx::query(
            "INSERT INTO rust_blobs (app_id, location_id, data) VALUES ($1, $2, $3)
             ON CONFLICT (app_id, location_id) DO UPDATE
             SET data = rust_blobs.data || EXCLUDED.data",
        )
        .bind(app_id)
        .bind(location_id)
        .bind(new_bytes)
        .execute(&mut *tx)
        .await
        .map_err(InstantError::from)?;
    }
    tx.commit().await.map_err(InstantError::from)?;
    Ok(current + new_bytes.len() as i64)
}

// ---------------------------------------------------------------------------
// public API

pub async fn put_blob(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
    bytes: &[u8],
    meta: &BlobMeta,
) -> Result<u64> {
    check_location_id(location_id)?;
    // Resolved once: the same destination names the marker and receives the
    // object, so a reassignment racing this upload cannot split the two.
    if let Some(dest) = app_destination(state, app_id).await? {
        record_blob_owner(state, app_id, location_id, DESTINATION, &dest.name).await?;
        let key = object_key(app_id, location_id);
        let put = dest.client().put(
            &key,
            bytes.to_vec(),
            &meta.content_type,
            &meta.content_disposition,
        );
        // The store's error names its endpoint and bucket (on some providers
        // the account too): logged here, not sent to whoever uploaded.
        if let Err(e) = put.await {
            tracing::warn!(%app_id, destination = %dest.name, "s3 put {location_id}: {e}");
            return Err(InstantError::internal(
                "upload to the storage destination failed",
            ));
        }
        return Ok(bytes.len() as u64);
    }
    remember_blob_owner(state, app_id, location_id).await?;
    match backend() {
        Backend::Postgres => pg_put(state, app_id, location_id, bytes).await?,
        Backend::Disk => {
            let path = blob_path(app_id, location_id)?;
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| InstantError::internal(format!("storage mkdir: {e}")))?;
            }
            tokio::fs::write(&path, bytes)
                .await
                .map_err(|e| InstantError::internal(format!("storage write: {e}")))?;
        }
        Backend::S3 => {
            s3_client()?
                .put(
                    &object_key(app_id, location_id),
                    bytes.to_vec(),
                    &meta.content_type,
                    &meta.content_disposition,
                )
                .await?;
        }
    }
    Ok(bytes.len() as u64)
}

pub async fn read_blob(state: &AppState, app_id: Uuid, location_id: &str) -> Option<Vec<u8>> {
    check_location_id(location_id).ok()?;
    match backend() {
        Backend::Postgres => pg_get(state, app_id, location_id).await,
        Backend::Disk => {
            let path = blob_path(app_id, location_id).ok()?;
            tokio::fs::read(&path).await.ok()
        }
        Backend::S3 => {
            if is_stream_key(location_id) {
                if let Some(bytes) = pg_get(state, app_id, location_id).await {
                    return Some(bytes);
                }
            }
            match s3_client()
                .ok()?
                .get(&object_key(app_id, location_id))
                .await
            {
                Ok(bytes) => bytes,
                Err(e) => {
                    tracing::warn!("s3 read {location_id}: {e}");
                    None
                }
            }
        }
    }
}

pub async fn blob_size(state: &AppState, app_id: Uuid, location_id: &str) -> i64 {
    if check_location_id(location_id).is_err() {
        return 0;
    }
    match backend() {
        Backend::Postgres => pg_size(state, app_id, location_id).await.unwrap_or(0),
        Backend::Disk => match blob_path(app_id, location_id) {
            Ok(path) => tokio::fs::metadata(&path)
                .await
                .map(|m| m.len() as i64)
                .unwrap_or(0),
            Err(_) => 0,
        },
        Backend::S3 => {
            if is_stream_key(location_id) {
                if let Some(n) = pg_size(state, app_id, location_id).await {
                    return n;
                }
            }
            match s3_client() {
                Ok(c) => c
                    .head(&object_key(app_id, location_id))
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(0),
                Err(_) => 0,
            }
        }
    }
}

/// Append bytes at `offset` (must be <= current size; overlap is skipped).
/// Returns the new total size. Used by streams.
pub async fn append_blob(
    state: &AppState,
    app_id: Uuid,
    location_id: &str,
    offset: i64,
    bytes: &[u8],
) -> Result<i64> {
    check_location_id(location_id)?;
    remember_blob_owner(state, app_id, location_id).await?;
    match backend() {
        // S3 objects are immutable: spool live appends through postgres and
        // move the finished stream over in finalize_blob.
        Backend::Postgres | Backend::S3 => {
            pg_append(state, app_id, location_id, offset, bytes).await
        }
        Backend::Disk => {
            let path = blob_path(app_id, location_id)?;
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| InstantError::internal(format!("storage mkdir: {e}")))?;
            }
            let current = tokio::fs::metadata(&path)
                .await
                .map(|m| m.len() as i64)
                .unwrap_or(0);
            let new_bytes = new_tail(current, offset, bytes)?;
            if !new_bytes.is_empty() {
                use tokio::io::AsyncWriteExt;
                let mut f = tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                    .await
                    .map_err(|e| InstantError::internal(format!("stream open: {e}")))?;
                f.write_all(new_bytes)
                    .await
                    .map_err(|e| InstantError::internal(format!("stream write: {e}")))?;
                f.flush().await.ok();
            }
            Ok(current + new_bytes.len() as i64)
        }
    }
}

/// A stream is done: on the S3 backend, move its spooled bytes from
/// postgres to the bucket (write S3 first, then drop the spool row, so a
/// reader always finds the bytes in one place or the other). No-op for the
/// other backends.
pub async fn finalize_blob(state: &AppState, app_id: Uuid, location_id: &str) -> Result<()> {
    if backend() != Backend::S3 {
        return Ok(());
    }
    check_location_id(location_id)?;
    remember_blob_owner(state, app_id, location_id).await?;
    let Some(bytes) = pg_get(state, app_id, location_id).await else {
        return Ok(());
    };
    s3_client()?
        .put(
            &object_key(app_id, location_id),
            bytes,
            "text/plain; charset=utf-8",
            DEFAULT_CONTENT_DISPOSITION,
        )
        .await?;
    pg_delete(state, app_id, location_id).await;
    Ok(())
}

pub async fn delete_blob(state: &AppState, app_id: Uuid, location_id: &str) {
    if check_location_id(location_id).is_err() {
        return;
    }
    // A blob is deleted where it was written. For a destination this node
    // lacks nothing is deleted here (`destination` logs it): the queued
    // `app_files_to_sweep` row is what guarantees the cleanup. When the
    // marker cannot be read, the default store is tried as it always was: a
    // key written to a destination does not exist there.
    match marked_destination(state, app_id, location_id).await {
        Ok(None) => {}
        Ok(Some(name)) => {
            if let Ok(dest) = destination(&name) {
                if let Err(e) = dest.client().delete(&object_key(app_id, location_id)).await {
                    tracing::warn!(destination = %dest.name, "s3 delete {location_id}: {e}");
                }
            }
            return;
        }
        Err(e) => tracing::warn!(%app_id, "storage delete {location_id}: no marker: {e}"),
    }
    match backend() {
        Backend::Postgres => pg_delete(state, app_id, location_id).await,
        Backend::Disk => {
            if let Ok(path) = blob_path(app_id, location_id) {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
        Backend::S3 => {
            if is_stream_key(location_id) {
                pg_delete(state, app_id, location_id).await;
            }
            if let Ok(c) = s3_client() {
                if let Err(e) = c.delete(&object_key(app_id, location_id)).await {
                    tracing::warn!("s3 delete {location_id}: {e}");
                }
            }
        }
    }
}

/// Signature stable within a day (legacy signs with day-bucketed instants so
/// browser caches can reuse URLs).
fn sign(secret: &str, app_id: Uuid, location_id: &str, day: i64) -> String {
    use hmac::{Hmac, Mac};
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
    mac.update(app_id.as_bytes());
    mac.update(location_id.as_bytes());
    mac.update(&day.to_be_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Constant-time equality for the URL signature.
fn sig_eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// Start of the current UTC day: legacy `bucketed-signing-instant`.
fn day_bucket() -> (i64, chrono::DateTime<chrono::Utc>) {
    let day = chrono::Utc::now().timestamp() / 86_400;
    let instant = chrono::DateTime::from_timestamp(day * 86_400, 0).unwrap_or_default();
    (day, instant)
}

pub fn download_url(state: &AppState, app_id: Uuid, location_id: &str) -> String {
    let (day, instant) = day_bucket();
    // Presigning here assumes the blob is in the default bucket. On a node
    // with named destinations that is no longer known without a lookup (and
    // this runs inside synchronous result shaping), so every url goes through
    // `serve`, which looks the blob's store up and redirects.
    if backend() == Backend::S3 && destinations().is_empty() {
        if let Some(c) = s3() {
            if c.cfg.presign {
                if let Some(url) = c.presigned_get(&object_key(app_id, location_id), instant) {
                    return url;
                }
            }
        }
    }
    let sig = sign(&state.cfg.secret, app_id, location_id, day);
    format!(
        "{}/storage/serve/{}/{}?d={}&sig={}",
        state.cfg.base_url, app_id, location_id, day, sig
    )
}

pub async fn serve(
    State(state): State<Arc<AppState>>,
    Path((app_id, location_id)): Path<(Uuid, String)>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let day: i64 = params.get("d").and_then(|d| d.parse().ok()).unwrap_or(0);
    let sig = params.get("sig").cloned().unwrap_or_default();
    let now_day = chrono::Utc::now().timestamp() / 86_400;
    // valid for 7 days from its signing day; a day in the future is not a
    // signing day we ever produced
    if day > now_day
        || now_day - day > 7
        || !sig_eq(&sign(&state.cfg.secret, app_id, &location_id, day), &sig)
    {
        return (StatusCode::FORBIDDEN, "invalid signature").into_response();
    }
    // After the signature check so scanners without valid urls (already a
    // cheap 403) can't drain an app's download budget.
    if let Err(retry) = state.limiters.storage_serve.check(app_id, 1.0) {
        return crate::routes::runtime::err_response(&crate::rate_limit::rate_limited_err(retry));
    }
    let dest = match blob_destination(&state, app_id, &location_id).await {
        Ok(dest) => dest,
        Err(e) => return crate::routes::runtime::err_response(&e),
    };
    // A store that presigns gets a redirect, so the bytes (and Range
    // requests) go straight to it: a named destination, or the default
    // bucket on a node whose `download_url` stopped presigning (see there).
    let presigner = match dest {
        Some(dest) => Some(dest.client()),
        None if backend() == Backend::S3 && !destinations().is_empty() => s3(),
        None => None,
    };
    if let Some(client) = presigner.filter(|c| c.cfg.presign) {
        // Signed for the day this url was signed, not today: the redirect
        // must not outlive the 7 days the url itself was good for.
        let signed_on = chrono::DateTime::from_timestamp(day * 86_400, 0).unwrap_or_default();
        if let Some(url) = client.presigned_get(&object_key(app_id, &location_id), signed_on) {
            return Redirect::temporary(&url).into_response();
        }
    }
    let bytes = match dest {
        Some(dest) => match dest.client().get(&object_key(app_id, &location_id)).await {
            Ok(bytes) => bytes,
            Err(e) => {
                tracing::warn!(destination = %dest.name, "s3 read {location_id}: {e}");
                None
            }
        },
        None => read_blob(&state, app_id, &location_id).await,
    };
    match bytes {
        Some(bytes) => {
            let meta = file_meta(&state, app_id, &location_id)
                .await
                .unwrap_or_default();
            (
                [
                    (header::CONTENT_TYPE, meta.content_type),
                    (header::CONTENT_DISPOSITION, meta.content_disposition),
                    // blobs are immutable per location-id (a replaced file
                    // gets a new one), matching legacy's presigned
                    // response-cache-control
                    (
                        header::CACHE_CONTROL,
                        crate::s3::RESPONSE_CACHE_CONTROL.to_string(),
                    ),
                    // Legacy serves blobs from the S3 origin; here they come
                    // off the API origin with uploader-chosen content-type /
                    // disposition, so an `inline` text/html upload would be
                    // stored XSS against the API host. The sandbox CSP keeps
                    // such a document scriptless and origin-less without
                    // changing the bytes or headers a browser reads.
                    (
                        header::CONTENT_SECURITY_POLICY,
                        "sandbox; default-src 'none'".to_string(),
                    ),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
                ],
                bytes,
            )
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

async fn file_meta(state: &AppState, app_id: Uuid, location_id: &str) -> Option<BlobMeta> {
    let loc_attr = instant_core::system_catalog::attr_id("$files", "location-id");
    let ct_attr = instant_core::system_catalog::attr_id("$files", "content-type");
    let cd_attr = instant_core::system_catalog::attr_id("$files", "content-disposition");
    let row = sqlx::query(
        "SELECT ct.value AS ct, cd.value AS cd FROM triples t
         LEFT JOIN triples ct ON ct.app_id = t.app_id AND ct.entity_id = t.entity_id AND ct.attr_id = $3
         LEFT JOIN triples cd ON cd.app_id = t.app_id AND cd.entity_id = t.entity_id AND cd.attr_id = $5
         WHERE t.app_id = $1 AND t.attr_id = $2 AND t.value = to_jsonb($4::text) LIMIT 1",
    )
    .bind(app_id)
    .bind(loc_attr)
    .bind(ct_attr)
    .bind(location_id)
    .bind(cd_attr)
    .fetch_optional(&state.pool)
    .await
    .ok()??;
    let pick = |col: &str, default: &str| {
        row.try_get::<Option<serde_json::Value>, _>(col)
            .ok()
            .flatten()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| default.to_string())
    };
    Some(BlobMeta {
        content_type: pick("ct", DEFAULT_CONTENT_TYPE),
        content_disposition: pick("cd", DEFAULT_CONTENT_DISPOSITION),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn vars(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    #[test]
    fn destinations_come_from_the_listed_names() {
        let var = vars(&[
            ("S3_DESTINATIONS", " photos, archive ,photos,"),
            ("S3_DEST_PHOTOS_BUCKET", "p"),
            ("S3_DEST_PHOTOS_ACCESS_KEY_ID", "k"),
            ("S3_DEST_PHOTOS_SECRET_ACCESS_KEY", "s"),
            ("S3_DEST_ARCHIVE_BUCKET", "a"),
            ("S3_DEST_ARCHIVE_ACCESS_KEY_ID", "k"),
            ("S3_DEST_ARCHIVE_SECRET_ACCESS_KEY", "s"),
        ]);
        let all = load_destinations(&var).expect("destinations");
        let names: Vec<&str> = all.keys().map(|s| s.as_str()).collect();
        assert_eq!(names, ["archive", "photos"]);
        assert_eq!(all["photos"].name, "photos");
        assert_eq!(all["photos"].client().cfg.bucket, "p");
        assert!(load_destinations(&vars(&[])).expect("none").is_empty());
        assert!(load_destinations(&vars(&[("S3_DESTINATIONS", " , ")]))
            .expect("blank")
            .is_empty());
    }

    #[test]
    fn a_destination_missing_its_bucket_or_keys_fails_the_boot() {
        let no_bucket = load_destinations(&vars(&[("S3_DESTINATIONS", "photos")]))
            .err()
            .expect("no bucket");
        assert_eq!(no_bucket.to_string(), "S3_DEST_PHOTOS_BUCKET is required");
        let no_keys = load_destinations(&vars(&[
            ("S3_DESTINATIONS", "photos"),
            ("S3_DEST_PHOTOS_BUCKET", "p"),
            ("S3_DEST_PHOTOS_ACCESS_KEY_ID", "k"),
        ]))
        .err()
        .expect("no keys");
        assert_eq!(
            no_keys.to_string(),
            "S3_DEST_PHOTOS_ACCESS_KEY_ID and S3_DEST_PHOTOS_SECRET_ACCESS_KEY are required (named destinations use static keys)"
        );
    }

    #[test]
    fn destination_names_are_validated() {
        for bad in ["Photos", "a-b", "1a", "a b", "_a", &"a".repeat(33)] {
            let err = load_destinations(&vars(&[("S3_DESTINATIONS", bad)]))
                .err()
                .expect("invalid name")
                .to_string();
            assert_eq!(
                err,
                format!("S3_DESTINATIONS: \"{bad}\" is not a valid destination name (lowercase letters, digits and _, starting with a letter, at most 32 characters)")
            );
        }
        let longest = "a".repeat(32);
        let prefix = format!("S3_DEST_{}_", longest.to_uppercase());
        let ok = load_destinations(&vars(&[
            ("S3_DESTINATIONS", &longest),
            (&format!("{prefix}BUCKET"), "b"),
            (&format!("{prefix}ACCESS_KEY_ID"), "k"),
            (&format!("{prefix}SECRET_ACCESS_KEY"), "s"),
        ]));
        assert!(ok.is_ok(), "32 characters is the longest valid name");
    }

    #[test]
    fn two_names_that_read_the_same_variable_fail_the_boot() {
        // S3_DEST_MEDIA_PUBLIC_ENDPOINT: `media`'s public endpoint, or the
        // endpoint of `media_public`?
        let pairs = [
            ("S3_DESTINATIONS", "media_public,media"),
            ("S3_DEST_MEDIA_BUCKET", "b"),
            ("S3_DEST_MEDIA_ACCESS_KEY_ID", "k"),
            ("S3_DEST_MEDIA_SECRET_ACCESS_KEY", "s"),
            ("S3_DEST_MEDIA_PUBLIC_BUCKET", "b"),
            ("S3_DEST_MEDIA_PUBLIC_ACCESS_KEY_ID", "k"),
            ("S3_DEST_MEDIA_PUBLIC_SECRET_ACCESS_KEY", "s"),
        ];
        let err = load_destinations(&vars(&pairs))
            .err()
            .expect("ambiguous names");
        assert_eq!(
            err.to_string(),
            "S3_DESTINATIONS: \"media\" and \"media_public\" both read S3_DEST_MEDIA_PUBLIC_ENDPOINT; rename one of them"
        );
    }

    const NOT_CONFIGURED: &str = "storage destination is not configured on this server";

    async fn assign(pool: &sqlx::PgPool, app_id: Uuid, destination: &str) {
        sqlx::query(
            "INSERT INTO rust_app_storage (app_id, destination) VALUES ($1, $2)
             ON CONFLICT (app_id) DO UPDATE SET destination = EXCLUDED.destination",
        )
        .bind(app_id)
        .bind(destination)
        .execute(pool)
        .await
        .expect("assign");
    }

    #[tokio::test]
    async fn upload_destination_follows_the_app_row() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        assert!(app_destination(&state, app_id)
            .await
            .expect("no row")
            .is_none());
        assign(&state.pool, app_id, "unit_a").await;
        let name = |d: Option<&'static Destination>| d.map(|d| d.name.clone());
        assert_eq!(
            name(app_destination(&state, app_id).await.expect("a")).as_deref(),
            Some("unit_a")
        );
        // a change is visible to the very next call: nothing is cached
        assign(&state.pool, app_id, "unit_b").await;
        assert_eq!(
            name(app_destination(&state, app_id).await.expect("b")).as_deref(),
            Some("unit_b")
        );
        assign(&state.pool, app_id, "unit_missing").await;
        let err = app_destination(&state, app_id)
            .await
            .err()
            .expect("unknown destination");
        assert_eq!((err.status, err.message.as_str()), (500, NOT_CONFIGURED));
        sqlx::query("DELETE FROM rust_app_storage WHERE app_id = $1")
            .bind(app_id)
            .execute(&state.pool)
            .await
            .expect("unassign");
        assert!(app_destination(&state, app_id)
            .await
            .expect("back to default")
            .is_none());
    }

    #[tokio::test]
    async fn blob_destination_follows_the_marker() {
        crate::test_support::destinations();
        crate::test_support::bootstrapped_state().await;
        // in a transaction no one commits: the S3 marker below would change
        // what the sweeper's claim tests see if it reached the database
        let state = crate::test_support::one_connection_state("BEGIN").await;
        let app_id = Uuid::new_v4();
        let loc = Uuid::new_v4().to_string();
        let name = |d: Option<&'static Destination>| d.map(|d| d.name.clone());
        assert!(blob_destination(&state, app_id, &loc)
            .await
            .expect("no marker")
            .is_none());
        record_blob_owner(&state, app_id, &loc, "postgres", "")
            .await
            .expect("marker");
        assert!(blob_destination(&state, app_id, &loc)
            .await
            .expect("default")
            .is_none());
        // a default bucket that happens to be named like a destination is not that destination
        record_blob_owner(&state, app_id, &loc, "s3", "unit_a")
            .await
            .expect("marker");
        assert!(blob_destination(&state, app_id, &loc)
            .await
            .expect("default s3")
            .is_none());
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_a")
            .await
            .expect("marker");
        assert_eq!(
            name(blob_destination(&state, app_id, &loc).await.expect("named")).as_deref(),
            Some("unit_a")
        );
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_missing")
            .await
            .expect("marker");
        let err = blob_destination(&state, app_id, &loc)
            .await
            .err()
            .expect("unknown destination");
        assert_eq!((err.status, err.message.as_str()), (500, NOT_CONFIGURED));
        assert!(blob_destination(&state, app_id, "../escape").await.is_err());
    }

    async fn count(pool: &sqlx::PgPool, table: &str, app_id: Uuid) -> i64 {
        sqlx::query_scalar(&format!("SELECT count(*) FROM {table} WHERE app_id = $1"))
            .bind(app_id)
            .fetch_one(pool)
            .await
            .expect("count")
    }

    async fn marker(pool: &sqlx::PgPool, app_id: Uuid, loc: &str) -> (String, String) {
        sqlx::query_as(
            "SELECT backend, bucket FROM rust_file_backends WHERE app_id = $1 AND location_id = $2",
        )
        .bind(app_id)
        .bind(loc)
        .fetch_one(pool)
        .await
        .expect("marker")
    }

    // The upload and delete tests below run on the default backend the test
    // process gets (postgres: STORAGE_BACKEND is not set for `cargo test`).

    #[tokio::test]
    async fn an_upload_for_an_unknown_destination_writes_nothing() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        assign(&state.pool, app_id, "unit_missing").await;
        let loc = Uuid::new_v4().to_string();
        let err = put_blob(&state, app_id, &loc, b"bytes", &BlobMeta::default())
            .await
            .expect_err("must fail");
        assert_eq!(err.message, NOT_CONFIGURED);
        assert_eq!(count(&state.pool, "rust_file_backends", app_id).await, 0);
        assert_eq!(count(&state.pool, "rust_blobs", app_id).await, 0);
    }

    #[tokio::test]
    async fn an_upload_goes_to_the_apps_destination_with_its_marker() {
        let seen = crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        assign(&state.pool, app_id, "unit_c").await;
        let loc = Uuid::new_v4().to_string();
        let n = put_blob(&state, app_id, &loc, b"bytes", &BlobMeta::default())
            .await
            .expect("upload");
        assert_eq!(n, 5);
        let put = format!("PUT /unit-c-bucket/{} ", object_key(app_id, &loc));
        assert!(
            seen.lock()
                .expect("seen")
                .iter()
                .any(|l| l.starts_with(&put)),
            "the destination received the object"
        );
        assert_eq!(count(&state.pool, "rust_blobs", app_id).await, 0);
        let (backend, bucket) = marker(&state.pool, app_id, &loc).await;
        assert_eq!((backend.as_str(), bucket.as_str()), (DESTINATION, "unit_c"));
        // deleting follows the marker, whatever the app is assigned to now
        assign(&state.pool, app_id, "unit_a").await;
        delete_blob(&state, app_id, &loc).await;
        let delete = format!("DELETE /unit-c-bucket/{} ", object_key(app_id, &loc));
        assert!(
            seen.lock()
                .expect("seen")
                .iter()
                .any(|l| l.starts_with(&delete)),
            "the delete went to the destination the blob was written to"
        );
    }

    #[tokio::test]
    async fn a_failed_upload_to_a_destination_never_lands_in_the_default_store() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        assign(&state.pool, app_id, "unit_a").await; // nothing listens on its endpoint
        let loc = Uuid::new_v4().to_string();
        let err = put_blob(&state, app_id, &loc, b"bytes", &BlobMeta::default())
            .await
            .expect_err("must fail");
        // the store's own error names its endpoint and bucket: that goes to
        // the log, not to whoever uploaded
        assert_eq!(
            (err.status, err.message.as_str()),
            (500, "upload to the storage destination failed")
        );
        assert_eq!(count(&state.pool, "rust_blobs", app_id).await, 0);
        let (backend, bucket) = marker(&state.pool, app_id, &loc).await;
        assert_eq!((backend.as_str(), bucket.as_str()), (DESTINATION, "unit_a"));
    }

    #[tokio::test]
    async fn deleting_a_blob_of_an_unknown_destination_leaves_the_default_store_alone() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        let loc = Uuid::new_v4().to_string();
        put_blob(&state, app_id, &loc, b"bytes", &BlobMeta::default())
            .await
            .expect("default upload");
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_missing")
            .await
            .expect("marker");
        delete_blob(&state, app_id, &loc).await;
        assert_eq!(count(&state.pool, "rust_blobs", app_id).await, 1);
    }

    #[tokio::test]
    async fn an_upload_whose_assignment_cannot_be_read_writes_nothing() {
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        let loc = Uuid::new_v4().to_string();
        // on this connection the lookup in rust_app_storage is an error
        let broken = crate::test_support::one_connection_state(
            "CREATE TEMP TABLE rust_app_storage (app_id uuid)",
        )
        .await;
        assert!(
            put_blob(&broken, app_id, &loc, b"bytes", &BlobMeta::default())
                .await
                .is_err(),
            "not knowing the app's destination is not the same as having none"
        );
        assert_eq!(count(&state.pool, "rust_file_backends", app_id).await, 0);
        assert!(read_blob(&state, app_id, &loc).await.is_none());
    }

    #[tokio::test]
    async fn a_delete_whose_marker_cannot_be_read_still_reaches_the_default_store() {
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        let loc = Uuid::new_v4().to_string();
        put_blob(&state, app_id, &loc, b"bytes", &BlobMeta::default())
            .await
            .expect("default upload");
        // on this connection the lookup in rust_file_backends is an error
        let broken = crate::test_support::one_connection_state(
            "CREATE TEMP TABLE rust_file_backends (app_id uuid)",
        )
        .await;
        assert!(blob_destination(&broken, app_id, &loc).await.is_err());
        delete_blob(&broken, app_id, &loc).await;
        assert!(
            read_blob(&state, app_id, &loc).await.is_none(),
            "the blob is deleted from the default store, as before destinations existed"
        );
    }

    async fn get(state: &Arc<AppState>, app_id: Uuid, loc: &str, day: i64) -> Response {
        let params = HashMap::from([
            ("d".to_string(), day.to_string()),
            ("sig".to_string(), sign(&state.cfg.secret, app_id, loc, day)),
        ]);
        serve(
            State(state.clone()),
            Path((app_id, loc.to_string())),
            Query(params),
        )
        .await
    }

    fn today() -> i64 {
        chrono::Utc::now().timestamp() / 86_400
    }

    async fn forget(state: &AppState, app_id: Uuid) {
        sqlx::query("DELETE FROM rust_file_backends WHERE app_id = $1")
            .bind(app_id)
            .execute(&state.pool)
            .await
            .expect("clean");
    }

    #[tokio::test]
    async fn serve_redirects_to_the_destination_signed_for_the_urls_own_day() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let (app_id, loc) = (Uuid::new_v4(), Uuid::new_v4().to_string());
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_a")
            .await
            .expect("marker");
        let day = today() - 3;
        let res = get(&state, app_id, &loc, day).await;
        assert_eq!(res.status(), StatusCode::TEMPORARY_REDIRECT);
        let location = res.headers()[header::LOCATION].to_str().expect("location");
        assert!(
            location.starts_with(&format!("http://127.0.0.1:9/unit-a-bucket/{app_id}/")),
            "{location}"
        );
        let signed_on = chrono::DateTime::from_timestamp(day * 86_400, 0)
            .expect("day")
            .format("%Y%m%dT000000Z");
        assert!(
            location.contains(&format!("X-Amz-Date={signed_on}")),
            "{location}"
        );
        forget(&state, app_id).await;
    }

    #[tokio::test]
    async fn serve_fails_loudly_when_the_destination_is_unknown_here() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let (app_id, loc) = (Uuid::new_v4(), Uuid::new_v4().to_string());
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_missing")
            .await
            .expect("marker");
        let res = get(&state, app_id, &loc, today()).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        forget(&state, app_id).await;
    }

    #[tokio::test]
    async fn serve_proxies_a_destination_that_does_not_presign() {
        let seen = crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let (app_id, loc) = (Uuid::new_v4(), Uuid::new_v4().to_string());
        record_blob_owner(&state, app_id, &loc, DESTINATION, "unit_b")
            .await
            .expect("marker");
        // unit_b has PRESIGN=0: no redirect, the node fetches the object
        let res = get(&state, app_id, &loc, today()).await;
        assert_eq!(res.status(), StatusCode::OK);
        let fetched = format!("GET /unit-b-bucket/{} ", object_key(app_id, &loc));
        assert!(
            seen.lock()
                .expect("seen")
                .iter()
                .any(|l| l.starts_with(&fetched)),
            "the node read the object from the destination"
        );
        forget(&state, app_id).await;
    }

    #[tokio::test]
    async fn serve_is_unchanged_for_a_blob_in_the_default_store() {
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let app_id = crate::test_support::mk_app(&state.pool).await;
        let loc = Uuid::new_v4().to_string();
        put_blob(&state, app_id, &loc, b"default bytes", &BlobMeta::default())
            .await
            .expect("upload");
        let res = get(&state, app_id, &loc, today()).await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .expect("body");
        assert_eq!(&body[..], b"default bytes");
        // and a signature check still comes first
        let params = HashMap::from([("d".to_string(), today().to_string())]);
        let res = serve(State(state.clone()), Path((app_id, loc)), Query(params)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn app_storage_rejects_names_that_could_not_be_env_vars() {
        let state = crate::test_support::bootstrapped_state().await;
        for bad in [
            "Photos",
            "",
            "a-b",
            "http://169.254.169.254/",
            &"a".repeat(33),
        ] {
            let res =
                sqlx::query("INSERT INTO rust_app_storage (app_id, destination) VALUES ($1, $2)")
                    .bind(Uuid::new_v4())
                    .bind(bad)
                    .execute(&state.pool)
                    .await;
            assert!(res.is_err(), "{bad:?} must be rejected");
        }
    }
}
