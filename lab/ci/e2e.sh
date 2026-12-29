#!/usr/bin/env bash
# Runs inside the CI-like container (see bin/ci-e2e). Boots the nodes the
# repository's workflow boots for its storage steps, plus the three nodes the
# patch adds, and runs the storage e2e scripts. One PASS/FAIL line per script.
set -uo pipefail
cd /repo
export DATABASE_URL=postgres://instant:instant@localhost:5432/instant
SERVER="/out/$BIN/instant-server"
./scripts/apply-migrations.sh | tail -1

wait_health() { for p in "$@"; do for i in $(seq 1 60); do curl -sf "http://localhost:$p/health" >/dev/null && break; sleep 1; done; done; }

# the postgres-backed pair every other e2e step uses
PORT=8888 BASE_URL=http://localhost:8888 $SERVER > /tmp/server1.log 2>&1 &
PORT=8889 BASE_URL=http://localhost:8889 $SERVER > /tmp/server2.log 2>&1 &
wait_health 8888 8889

# S3-backed nodes, as in "Boot S3-backed nodes"
(
  export STORAGE_BACKEND=s3 S3_BUCKET=instant-rust-bucket S3_ENDPOINT=http://localhost:9000 AWS_REGION=us-east-1
  export AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin
  export INSTANT_STORAGE_SWEEP_SECS=1 INSTANT_STORAGE_SWEEP_GRACE_HOURS=0 INSTANT_HARD_DELETE_GRACE_HOURS=0 INSTANT_HARD_DELETE_SWEEP_SECS=1
  PORT=8898 BASE_URL=http://localhost:8898 $SERVER > /tmp/server-s3-1.log 2>&1 &
  PORT=8899 BASE_URL=http://localhost:8899 $SERVER > /tmp/server-s3-2.log 2>&1 &
  S3_PRESIGN=0 PORT=8897 BASE_URL=http://localhost:8897 $SERVER > /tmp/server-s3-proxy.log 2>&1 &
)
wait_health 8898 8899 8897

fail=0
run() { # run <label> <command…>
  local label="$1"; shift
  if [ -n "${CI_ONLY:-}" ] && [[ "$label" != *"$CI_ONLY"* ]]; then return; fi
  local log="/tmp/$(echo "$label" | tr -c 'a-z0-9' '-').log"
  if "$@" > "$log" 2>&1; then echo "PASS  $label"; else echo "FAIL  $label"; tail -15 "$log" | sed 's/^/      /'; fail=1; fi
}
app() { ./scripts/create-app.sh "$1" > /tmp/app.txt; APP=$(grep '^app_id=' /tmp/app.txt | cut -d= -f2); TOKEN=$(grep '^admin_token=' /tmp/app.txt | cut -d= -f2); }

app "ci app"
run "streams (postgres nodes)" node scripts/streams-test.mjs "$APP"
run "multinode storage (postgres nodes)" node scripts/multinode-storage-test.mjs "$APP" "$TOKEN"
app "s3 app"
export NODE1_URL=http://localhost:8898 NODE2_URL=http://localhost:8899 PROXY_NODE_URL=http://localhost:8897
run "s3 storage backend" node scripts/s3-storage-test.mjs "$APP" "$TOKEN"
run "multinode storage (s3 nodes)" node scripts/multinode-storage-test.mjs "$APP" "$TOKEN"
app "s3 hard delete app"
run "s3 hard delete cleans the bucket" env SERVER_URL=http://localhost:8898 node scripts/s3-hard-delete-test.mjs "$APP" "$TOKEN"

# the nodes the patch adds to CI (ignored by a main binary: it does not read S3_DEST*)
(
  export S3_DESTINATIONS=alpha,beta
  export S3_DEST_ALPHA_BUCKET=instant-rust-alpha S3_DEST_ALPHA_ENDPOINT=http://localhost:9000
  export S3_DEST_ALPHA_ACCESS_KEY_ID=minioadmin S3_DEST_ALPHA_SECRET_ACCESS_KEY=minioadmin
  export S3_DEST_BETA_BUCKET=instant-rust-beta S3_DEST_BETA_ENDPOINT=http://localhost:9000 S3_DEST_BETA_PRESIGN=0
  export S3_DEST_BETA_ACCESS_KEY_ID=minioadmin S3_DEST_BETA_SECRET_ACCESS_KEY=minioadmin
  export INSTANT_STORAGE_SWEEP_SECS=1 INSTANT_STORAGE_SWEEP_GRACE_HOURS=0 INSTANT_HARD_DELETE_GRACE_HOURS=0 INSTANT_HARD_DELETE_SWEEP_SECS=1
  STORAGE_BACKEND=disk STORAGE_DIR=/tmp/instant-destinations PORT=8878 BASE_URL=http://localhost:8878 $SERVER > /tmp/server-dest-1.log 2>&1 &
  STORAGE_BACKEND=disk STORAGE_DIR=/tmp/instant-destinations PORT=8879 BASE_URL=http://localhost:8879 $SERVER > /tmp/server-dest-2.log 2>&1 &
  STORAGE_BACKEND=s3 S3_BUCKET=instant-rust-bucket S3_ENDPOINT=http://localhost:9000 AWS_REGION=us-east-1 \
    AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin \
    PORT=8877 BASE_URL=http://localhost:8877 $SERVER > /tmp/server-dest-s3.log 2>&1 &
)
wait_health 8878 8879 8877
run "storage destinations" env NODE1_URL=http://localhost:8878 NODE2_URL=http://localhost:8879 \
  PLAIN_NODE_URL=http://localhost:8888 S3_NODE_URL=http://localhost:8877 node scripts/storage-destinations-test.mjs
# the pre-existing S3 e2e once more, now that nodes with destinations share the database
app "s3 app, after destinations"
run "s3 storage backend (again, beside nodes with destinations)" node scripts/s3-storage-test.mjs "$APP" "$TOKEN"

if grep -l "panicked" /tmp/server*.log 2>/dev/null; then echo "FAIL  a server panicked"; fail=1; fi
echo "ci-e2e bin=$BIN store=$STORE: $([ $fail = 0 ] && echo ALL PASSED || echo SOME FAILED)"
exit $fail
