//! Drains `app_files_to_sweep`, the queue migration 52's triggers fill when a
//! `$files` location-id triple is deleted or replaced (port of
//! LEGACY/server/src/instant/storage/sweeper.clj).
//!
//! Synchronous deletes already remove most objects, but the trigger still
//! queues every deleted key and hard-deleting an app queues the keys of all its
//! live files while it removes their triples. This job is what makes those
//! rows (and any object a failed synchronous delete missed) eventually go
//! away. Rows become available after the legacy 32-day backup grace; a batch is
//! claimed with `FOR UPDATE SKIP LOCKED` so every node can work concurrently,
//! and a claim whose process died is reclaimed after 5 minutes.
//!
//! The queue drains on every storage backend so it cannot grow forever on a
//! non-S3 deployment; only the S3 backend has an object to delete. Nodes in
//! one deployment may use different backends (or buckets) while sharing the
//! database, so a claim is scoped to rows whose `rust_file_backends` marker
//! matches this node: otherwise a postgres/disk node would delete an S3 row
//! (and the `$files` bookkeeping) while the object stayed in the bucket.
//!
//! A node with named destinations (`crate::storage::Destination`) sweeps each
//! of them as a scope of its own, beside its default store. One store per
//! claim, all swept at the same time, keeps them independent: a destination
//! that is down or slow leaves only its own rows claimed for a retry, never
//! the default store's or another destination's. A delete a destination does
//! not answer is given up after 30 seconds, and the rest of its batch with
//! it, so a silent destination holds a pass for that long and no longer.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use instant_core::error::{InstantError, Result};
use sqlx::Row;
use uuid::Uuid;

use crate::s3::S3Client;
use crate::state::AppState;
use crate::storage::{Backend, DESTINATION};

/// Files per claim/delete loop (legacy `batch-size`).
const BATCH: i64 = 1000;
/// Max claims in one sweep before logging that the queue may be backed up
/// (legacy `default-max-loops`).
const MAX_LOOPS: usize = 1000;
/// A claimed row whose process stopped updating it is reclaimable after this
/// long (legacy's "5 minutes").
const RECLAIM_SECS: f64 = 5.0 * 60.0;
/// Object deletes in flight per claimed batch. Legacy sends one batch
/// DeleteObjects request; concurrent idempotent DeleteObject calls are the
/// same wire behavior without adding a second S3 request shape here.
const DELETE_CONCURRENCY: usize = 16;
/// How long a named destination gets to answer one object delete. A pass
/// waits for every store before the next one starts, so a destination that
/// accepts connections and says nothing must not hold it for the client's
/// own 5 minutes per 16 files. The default store keeps the client's limit.
const DESTINATION_DELETE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
struct SweepFile {
    id: Uuid,
    app_id: Uuid,
    location_id: String,
}

/// One store this node sweeps: the `rust_file_backends` owner it claims rows
/// for, and the client that deletes their objects (None where the sweeper
/// has no object to delete: the postgres and disk backends).
#[derive(Clone, Copy)]
struct SweepScope<'a> {
    owner: &'a str,
    /// The default S3 bucket, or a named destination's name.
    bucket: &'a str,
    client: Option<&'a Arc<S3Client>>,
    /// Longest wait for one object delete (None: the client's own limit).
    delete_timeout: Option<Duration>,
}

impl std::fmt::Debug for SweepScope<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.owner, self.bucket)
    }
}

/// This node's default store first, then each of its named destinations.
fn scopes() -> Result<Vec<SweepScope<'static>>> {
    let backend = crate::storage::backend();
    let client = if backend == Backend::S3 {
        Some(
            crate::storage::s3()
                .ok_or_else(|| InstantError::internal("s3 storage backend is not initialized"))?,
        )
    } else {
        None
    };
    let default = SweepScope {
        owner: backend.as_str(),
        bucket: client.map_or("", |c| c.cfg.bucket.as_str()),
        client,
        delete_timeout: None,
    };
    let named = crate::storage::destinations().values().map(|d| SweepScope {
        owner: DESTINATION,
        bucket: &d.name,
        client: Some(d.client()),
        delete_timeout: Some(DESTINATION_DELETE_TIMEOUT),
    });
    Ok(std::iter::once(default).chain(named).collect())
}

pub async fn run(state: Arc<AppState>) {
    let every = Duration::from_secs(state.cfg.storage_sweep_secs.max(1));
    tracing::info!(
        every_secs = every.as_secs(),
        grace_hours = state.cfg.storage_sweep_grace_hours,
        "storage sweeper started"
    );
    // First pass soon after boot (legacy chime starts at now); the cap avoids
    // a thundering herd of hourly nodes all sweeping at once after a deploy.
    tokio::time::sleep(every.min(Duration::from_secs(30))).await;
    loop {
        match sweep_once(&state).await {
            Ok(0) => {}
            Ok(n) => tracing::info!(files = n, "storage sweeper removed files"),
            Err(e) => tracing::warn!(error = %e, "storage sweep failed"),
        }
        tokio::time::sleep(every).await;
    }
}

/// Drain available rows in batches, every store at the same time. Returns
/// how many rows were removed, or the first error once every store is done.
pub async fn sweep_once(state: &AppState) -> Result<usize> {
    sweep_scopes(state, scopes()?).await
}

async fn sweep_scopes(state: &AppState, scopes: Vec<SweepScope<'_>>) -> Result<usize> {
    let grace_secs = (state.cfg.storage_sweep_grace_hours * 3600) as f64;
    let swept = futures::future::join_all(
        scopes
            .into_iter()
            .map(|scope| async move { (scope, sweep_scope(state, grace_secs, scope).await) }),
    )
    .await;
    let mut total = 0usize;
    let mut first_error = None;
    for (scope, result) in swept {
        match result {
            Ok(n) => total += n,
            Err(e) => {
                tracing::warn!(store = ?scope, error = %e, "storage sweep failed for one store");
                first_error.get_or_insert(e);
            }
        }
    }
    match first_error {
        Some(e) => {
            if total > 0 {
                tracing::info!(files = total, "storage sweeper removed files");
            }
            Err(e)
        }
        None => Ok(total),
    }
}

async fn sweep_scope(state: &AppState, grace_secs: f64, scope: SweepScope<'_>) -> Result<usize> {
    let mut total = 0usize;
    for loop_num in 0..MAX_LOOPS {
        let files = claim(state, grace_secs, scope).await?;
        if files.is_empty() {
            return Ok(total);
        }
        let n = files.len();
        delete_objects(scope, &files).await?;
        delete_rows(state, &files).await?;
        total += n;
        if n < BATCH as usize {
            return Ok(total);
        }
        if loop_num + 1 == MAX_LOOPS {
            tracing::warn!(
                max_loops = MAX_LOOPS,
                "storage sweeper hit its loop limit; the queue may be backed up"
            );
        }
    }
    Ok(total)
}

async fn claim(state: &AppState, grace_secs: f64, scope: SweepScope<'_>) -> Result<Vec<SweepFile>> {
    // Legacy files-available-wheres + claim-files!: oldest unclaimed rows, or
    // claims from a process that stopped heartbeating more than 5 minutes ago.
    // The owner join keeps each backend/bucket's rows for its own sweeper.
    // Rows queued before owner markers existed have no join row: legacy wrote
    // objects to S3, so an S3 sweeper adopts them; a non-S3 sweeper only does
    // so when this database has never recorded an S3 write (a pure non-S3
    // deployment upgraded from before the marker table). A named destination
    // is matched by name like a bucket and never adopts: every write to one
    // records its marker first.
    let rows = sqlx::query(
        r#"WITH to_update AS (
             SELECT f.id
               FROM app_files_to_sweep f
               LEFT JOIN rust_file_backends o
                 ON o.app_id = f.app_id AND o.location_id = f.location_id
              WHERE f.created_at < now() - make_interval(secs => $1)
                AND (f.process_id IS NULL
                     OR (f.process_id IS NOT NULL
                         AND f.updated_at < now() - make_interval(secs => $2)))
                AND ((o.backend = $5 AND ($5 NOT IN ('s3', 'destination') OR o.bucket = $6))
                     OR (o.backend IS NULL
                         AND ($5 = 's3'
                              OR ($5 <> 'destination'
                                  AND NOT EXISTS (SELECT 1 FROM rust_file_backends s3
                                                   WHERE s3.backend = 's3')))))
              ORDER BY f.created_at
              FOR UPDATE OF f SKIP LOCKED
              LIMIT $3
           )
           UPDATE app_files_to_sweep f
              SET process_id = $4, updated_at = now()
             FROM to_update
            WHERE f.id = to_update.id
           RETURNING f.id, f.app_id, f.location_id"#,
    )
    .bind(grace_secs)
    .bind(RECLAIM_SECS)
    .bind(BATCH)
    .bind(state.node_id.to_string())
    .bind(scope.owner)
    .bind(scope.bucket)
    .fetch_all(&state.pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| SweepFile {
            id: r.get("id"),
            app_id: r.get("app_id"),
            location_id: r.get("location_id"),
        })
        .collect())
}

async fn delete_objects(scope: SweepScope<'_>, files: &[SweepFile]) -> Result<()> {
    let Some(client) = scope.client else {
        return Ok(());
    };
    let keys: Vec<(Uuid, String)> = files
        .iter()
        .filter_map(|f| {
            if f.location_id.is_empty()
                || f.location_id.contains('/')
                || f.location_id.contains("..")
            {
                // Never let a malformed location-id turn into a key outside
                // the app's blob prefix. The row still goes away below.
                tracing::warn!(
                    app_id = %f.app_id,
                    location_id = %f.location_id,
                    "storage sweeper skipped a malformed location id"
                );
                None
            } else {
                Some((
                    f.app_id,
                    crate::storage::object_key(f.app_id, &f.location_id),
                ))
            }
        })
        .collect();
    // Set by the first delete that goes unanswered: the batch stays claimed
    // either way, so the rest of it is not sent to wait as well.
    let silent = &AtomicBool::new(false);
    let results: Vec<(Uuid, String, Result<()>)> = futures::stream::iter(keys)
        .map(|(app_id, key)| {
            let client = client.clone();
            async move {
                let unanswered = || Err(InstantError::internal("s3 delete timed out"));
                let result = match scope.delete_timeout {
                    Some(_) if silent.load(Ordering::Relaxed) => unanswered(),
                    Some(limit) => match tokio::time::timeout(limit, client.delete(&key)).await {
                        Ok(result) => result,
                        Err(_) => {
                            silent.store(true, Ordering::Relaxed);
                            unanswered()
                        }
                    },
                    None => client.delete(&key).await,
                };
                (app_id, key, result)
            }
        })
        .buffer_unordered(DELETE_CONCURRENCY)
        .collect()
        .await;
    let mut first_error = None;
    let mut failures = 0usize;
    for (app_id, key, result) in results {
        if let Err(e) = result {
            failures += 1;
            tracing::warn!(%app_id, %key, error = %e, "storage sweeper could not delete an object");
            first_error.get_or_insert(e);
        }
    }
    if let Some(e) = first_error {
        tracing::warn!(
            failures,
            "storage sweeper left the batch claimed for a retry after 5 minutes"
        );
        return Err(e);
    }
    Ok(())
}

async fn delete_rows(state: &AppState, files: &[SweepFile]) -> Result<()> {
    let ids: Vec<Uuid> = files.iter().map(|f| f.id).collect();
    let app_ids: Vec<Uuid> = files.iter().map(|f| f.app_id).collect();
    let location_ids: Vec<String> = files.iter().map(|f| f.location_id.clone()).collect();
    // Keep the row deletion and owner-marker cleanup together: a crash after
    // the queue row is gone would otherwise leak a marker forever.
    let mut tx = state.pool.begin().await.map_err(InstantError::from)?;
    sqlx::query("DELETE FROM app_files_to_sweep WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM rust_file_backends o
          USING unnest($1::uuid[], $2::text[]) AS x(app_id, location_id)
          WHERE o.app_id = x.app_id AND o.location_id = x.location_id",
    )
    .bind(&app_ids)
    .bind(&location_ids)
    .execute(&mut *tx)
    .await?;
    tx.commit().await.map_err(InstantError::from)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::DESTINATION;

    /// A claim takes any due row its scope may adopt, including the unmarked
    /// ones another test is asserting on: tests that claim run one at a time.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn scope<'a>(owner: &'a str, bucket: &'a str) -> SweepScope<'a> {
        SweepScope {
            owner,
            bucket,
            client: None,
            delete_timeout: None,
        }
    }

    async fn queue(pool: &sqlx::PgPool, app_id: Uuid, age: &str) -> String {
        let location_id = Uuid::new_v4().to_string();
        sqlx::query(&format!(
            "INSERT INTO app_files_to_sweep (app_id, location_id, created_at)
             VALUES ($1, $2, now() - interval '{age}')"
        ))
        .bind(app_id)
        .bind(&location_id)
        .execute(pool)
        .await
        .expect("insert sweep row");
        location_id
    }

    async fn queued(pool: &sqlx::PgPool, app_id: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT location_id FROM app_files_to_sweep WHERE app_id = $1 ORDER BY created_at",
        )
        .bind(app_id)
        .fetch_all(pool)
        .await
        .expect("sweep rows")
    }

    async fn pool() -> sqlx::PgPool {
        let url = std::env::var("DATABASE_URL")
            .unwrap_or_else(|_| "postgres://instant:instant@localhost:5432/instant".into());
        sqlx::PgPool::connect(&url).await.expect("connect postgres")
    }

    /// Regression for the mixed-backend CI flake: a postgres/disk node sharing
    /// the database must not claim an S3 row (nor an S3 row from another
    /// bucket); only the matching S3 bucket may claim it.
    #[tokio::test]
    async fn claim_is_scoped_to_backend_and_bucket() {
        let _serial = SERIAL.lock().await;
        let pool = pool().await;
        crate::storage::ensure_blob_table(&pool)
            .await
            .expect("ensure storage tables");
        let state = AppState::new(crate::state::Config::from_env(), pool.clone());
        let app_id = Uuid::new_v4();
        let location_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO app_files_to_sweep (app_id, location_id, created_at)
             VALUES ($1, $2, now() - interval '33 days')",
        )
        .bind(app_id)
        .bind(&location_id)
        .execute(&pool)
        .await
        .expect("insert sweep row");
        crate::storage::record_blob_owner(
            &state,
            app_id,
            &location_id,
            Backend::S3.as_str(),
            "test-bucket",
        )
        .await
        .expect("record owner");

        let postgres = scope("postgres", "");
        assert!(claim(&state, 0.0, postgres)
            .await
            .expect("claim as postgres")
            .is_empty());

        let other_bucket = scope("s3", "other-bucket");
        assert!(claim(&state, 0.0, other_bucket)
            .await
            .expect("claim as another bucket")
            .is_empty());

        let s3 = scope("s3", "test-bucket");
        let files = claim(&state, 0.0, s3).await.expect("claim as s3");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].app_id, app_id);
        assert_eq!(files[0].location_id, location_id);

        delete_rows(&state, &files)
            .await
            .expect("delete claimed rows");
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM app_files_to_sweep WHERE app_id = $1")
                .bind(app_id)
                .fetch_one(&pool)
                .await
                .expect("count sweep rows");
        assert_eq!(left, 0);
        let markers: i64 =
            sqlx::query_scalar("SELECT count(*) FROM rust_file_backends WHERE app_id = $1")
                .bind(app_id)
                .fetch_one(&pool)
                .await
                .expect("count owner markers");
        assert_eq!(markers, 0);

        // Legacy queue rows have no marker. With no S3 writes recorded, the
        // local backend adopts them; once an S3 write is recorded, it leaves
        // them for the S3 sweeper instead.
        let legacy_loc = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO app_files_to_sweep (app_id, location_id, created_at)
             VALUES ($1, $2, now() - interval '33 days')",
        )
        .bind(app_id)
        .bind(&legacy_loc)
        .execute(&pool)
        .await
        .expect("insert legacy sweep row");
        // a write to a named destination is not an S3 write: it must not
        // stop a non-S3 deployment from adopting its unmarked rows
        crate::storage::record_blob_owner(
            &state,
            app_id,
            &Uuid::new_v4().to_string(),
            DESTINATION,
            "unit_a",
        )
        .await
        .expect("record a destination write");
        let files = claim(&state, 0.0, postgres)
            .await
            .expect("claim unmarked row as postgres");
        assert_eq!(files.len(), 1);
        delete_rows(&state, &files)
            .await
            .expect("delete legacy row");

        let s3_loc = Uuid::new_v4().to_string();
        crate::storage::record_blob_owner(
            &state,
            app_id,
            &s3_loc,
            Backend::S3.as_str(),
            "test-bucket",
        )
        .await
        .expect("record an S3 write");
        sqlx::query(
            "INSERT INTO app_files_to_sweep (app_id, location_id, created_at)
             VALUES ($1, $2, now() - interval '33 days')",
        )
        .bind(app_id)
        .bind(&legacy_loc)
        .execute(&pool)
        .await
        .expect("insert another unmarked sweep row");
        assert!(claim(&state, 0.0, postgres)
            .await
            .expect("claim unmarked row with S3 present")
            .is_empty());
        sqlx::query("DELETE FROM app_files_to_sweep WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean sweep rows");
        sqlx::query("DELETE FROM rust_file_backends WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean owner markers");
    }

    #[tokio::test]
    async fn claim_is_scoped_to_one_named_destination() {
        let _serial = SERIAL.lock().await;
        crate::test_support::bootstrapped_state().await;
        // in a transaction no one commits: the S3 marker below (and the rows
        // the claims take) never reach another test, whatever happens here
        let state = crate::test_support::one_connection_state("BEGIN").await;
        let pool = state.pool.clone();
        let app_id = Uuid::new_v4();
        let location_id = queue(&pool, app_id, "33 days").await;
        crate::storage::record_blob_owner(&state, app_id, &location_id, DESTINATION, "unit_a")
            .await
            .expect("record owner");
        let unmarked = queue(&pool, app_id, "34 days").await;
        // an S3 write on record, so no non-S3 scope adopts the unmarked row
        crate::storage::record_blob_owner(&state, app_id, "elsewhere", "s3", "some-bucket")
            .await
            .expect("record an S3 write");
        let mine = |files: Vec<SweepFile>| {
            files
                .into_iter()
                .filter(|f| f.app_id == app_id)
                .map(|f| f.location_id)
                .collect::<Vec<_>>()
        };
        let release = || async {
            sqlx::query("UPDATE app_files_to_sweep SET process_id = NULL WHERE app_id = $1")
                .bind(app_id)
                .execute(&pool)
                .await
                .expect("release the claim");
        };

        for other in [
            scope("postgres", ""),
            scope("disk", ""),
            // another destination, and the name written to no destination at all
            scope(DESTINATION, "unit_b"),
            scope(DESTINATION, ""),
        ] {
            let got = mine(claim(&state, 0.0, other).await.expect("claim"));
            assert!(got.is_empty(), "{other:?} claimed {got:?}");
        }
        // a default bucket named like the destination is not the destination:
        // as an S3 scope it adopts the unmarked row, and only that one
        let homonym = mine(
            claim(&state, 0.0, scope("s3", "unit_a"))
                .await
                .expect("claim"),
        );
        assert_eq!(homonym, std::slice::from_ref(&unmarked));
        release().await;

        // the destination's own scope takes its row and never the unmarked one
        let got = mine(
            claim(&state, 0.0, scope(DESTINATION, "unit_a"))
                .await
                .expect("claim as the destination"),
        );
        assert_eq!(got, std::slice::from_ref(&location_id));
        assert_eq!(queued(&pool, app_id).await.len(), 2);
        release().await;

        // not even in a database with no S3 write on record, where the
        // unmarked row is up for adoption by the default non-S3 store
        sqlx::query("DELETE FROM rust_file_backends WHERE backend = 's3'")
            .execute(&pool)
            .await
            .expect("forget every S3 write");
        for named in [scope(DESTINATION, "unit_b"), scope(DESTINATION, "")] {
            let got = mine(claim(&state, 0.0, named).await.expect("claim"));
            assert!(got.is_empty(), "{named:?} claimed {got:?}");
        }
        let got = mine(
            claim(&state, 0.0, scope(DESTINATION, "unit_a"))
                .await
                .expect("claim as the destination"),
        );
        assert_eq!(got, [location_id]);
        let adopted = mine(
            claim(&state, 0.0, scope("postgres", ""))
                .await
                .expect("claim as postgres"),
        );
        assert_eq!(adopted, [unmarked]);
    }

    /// A destination that accepts the connection and never answers, holding
    /// the oldest due rows, must not delay the default store or the
    /// destinations that come after it.
    #[tokio::test]
    async fn a_destination_that_never_answers_does_not_delay_the_other_stores() {
        let _serial = SERIAL.lock().await;
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let pool = state.pool.clone();
        let app_id = Uuid::new_v4();
        let hung = queue(&pool, app_id, "36 days").await;
        let default = queue(&pool, app_id, "35 days").await;
        let live = queue(&pool, app_id, "34 days").await;
        for (loc, owner, bucket) in [
            (&hung, DESTINATION, "unit_blackhole"),
            (&default, "postgres", ""),
            (&live, DESTINATION, "unit_c"),
        ] {
            crate::storage::record_blob_owner(&state, app_id, loc, owner, bucket)
                .await
                .expect("record owner");
        }

        let sweep = tokio::spawn({
            let state = state.clone();
            async move { sweep_once(&state).await }
        });
        let give_up = std::time::Instant::now() + Duration::from_secs(5);
        while queued(&pool, app_id).await.len() > 1 && std::time::Instant::now() < give_up {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let left = queued(&pool, app_id).await;
        sweep.abort();
        sqlx::query("DELETE FROM app_files_to_sweep WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean sweep rows");
        sqlx::query("DELETE FROM rust_file_backends WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean owner markers");
        assert_eq!(
            left,
            [hung],
            "the other stores were swept while the silent one still had not answered"
        );
    }

    /// A destination that is down, holding the oldest due rows, must not keep
    /// the default store and the other destinations from being swept.
    #[tokio::test]
    async fn a_dead_destination_does_not_hold_back_the_other_stores() {
        let _serial = SERIAL.lock().await;
        let seen = crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let pool = state.pool.clone();
        let app_id = Uuid::new_v4();
        // oldest first: unit_a (nothing listens there), then the default
        // store (postgres in the test process), then unit_c (answers 204)
        let dead = queue(&pool, app_id, "36 days").await;
        let default = queue(&pool, app_id, "35 days").await;
        let live = queue(&pool, app_id, "34 days").await;
        for (loc, owner, bucket) in [
            (&dead, DESTINATION, "unit_a"),
            (&default, "postgres", ""),
            (&live, DESTINATION, "unit_c"),
        ] {
            crate::storage::record_blob_owner(&state, app_id, loc, owner, bucket)
                .await
                .expect("record owner");
        }

        let swept = sweep_once(&state).await;
        assert!(swept.is_err(), "the dead destination is still reported");
        assert_eq!(queued(&pool, app_id).await, std::slice::from_ref(&dead));
        let delete = format!(
            "DELETE /unit-c-bucket/{} ",
            crate::storage::object_key(app_id, &live)
        );
        assert!(
            seen.lock()
                .expect("seen")
                .iter()
                .any(|l| l.starts_with(&delete)),
            "the live destination's object was deleted"
        );
        let markers: Vec<String> =
            sqlx::query_scalar("SELECT location_id FROM rust_file_backends WHERE app_id = $1")
                .bind(app_id)
                .fetch_all(&pool)
                .await
                .expect("markers");
        assert_eq!(
            markers,
            [dead],
            "only the dead destination's marker is left"
        );

        sqlx::query("DELETE FROM app_files_to_sweep WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean sweep rows");
        sqlx::query("DELETE FROM rust_file_backends WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean owner markers");
    }

    /// A delete a destination never answers is given up, and with it the
    /// rest of the batch: the pass ends after one wait, however many files
    /// were due, and the batch stays claimed for the retry.
    #[tokio::test]
    async fn a_delete_a_destination_never_answers_is_given_up() {
        let _serial = SERIAL.lock().await;
        crate::test_support::destinations();
        let state = crate::test_support::bootstrapped_state().await;
        let pool = state.pool.clone();
        let app_id = Uuid::new_v4();
        // seven rounds of 16 deletes, were each round to wait on its own
        sqlx::query(
            "WITH due AS (
               INSERT INTO app_files_to_sweep (app_id, location_id, created_at)
               SELECT $1, gen_random_uuid()::text, now() - interval '33 days'
                 FROM generate_series(1, 100)
               RETURNING app_id, location_id)
             INSERT INTO rust_file_backends (app_id, location_id, backend, bucket)
             SELECT app_id, location_id, $2, 'unit_blackhole' FROM due",
        )
        .bind(app_id)
        .bind(DESTINATION)
        .execute(&pool)
        .await
        .expect("queue 100 rows of the silent destination");

        // the pass a node runs, with a wait short enough for a test
        let mut short = scopes().expect("scopes");
        for scope in short.iter_mut().filter(|s| s.owner == DESTINATION) {
            scope.delete_timeout = Some(Duration::from_secs(1));
        }
        let swept = tokio::time::timeout(Duration::from_secs(4), sweep_scopes(&state, short))
            .await
            .map(|pass| pass.is_err());
        let left = queued(&pool, app_id).await.len();
        sqlx::query("DELETE FROM app_files_to_sweep WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean sweep rows");
        sqlx::query("DELETE FROM rust_file_backends WHERE app_id = $1")
            .bind(app_id)
            .execute(&pool)
            .await
            .expect("clean owner markers");
        assert_eq!(
            swept,
            Ok(true),
            "the pass ended after one wait, reporting the destination"
        );
        assert_eq!(left, 100);

        // and the wait a node really uses: 30 seconds for each named
        // destination, the client's own limit for the default store
        let limits: Vec<_> = scopes()
            .expect("scopes")
            .iter()
            .map(|s| (s.owner, s.delete_timeout))
            .collect();
        assert_eq!(limits[0], ("postgres", None));
        assert!(limits.len() > 1);
        assert!(
            limits[1..]
                .iter()
                .all(|l| *l == (DESTINATION, Some(Duration::from_secs(30)))),
            "{limits:?}"
        );
    }
}
