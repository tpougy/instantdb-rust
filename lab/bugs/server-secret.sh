#!/usr/bin/env bash
# lab/bugs/server-secret.sh — main: a node given SERVER_SECRET on an empty,
# migrated database does not boot. Uses its own Postgres container.
set -uo pipefail
. "$(dirname "$0")/../bin/env.sh"
bin="${1:-main}"
docker rm -f storageperapp-bugpg >/dev/null 2>&1
docker run -d --name storageperapp-bugpg -e POSTGRES_USER=instant -e POSTGRES_PASSWORD=instant -e POSTGRES_DB=instant postgres:17 >/dev/null
for i in $(seq 1 60); do docker exec storageperapp-bugpg pg_isready -U instant -d instant >/dev/null 2>&1 && break; sleep 1; done; sleep 2
run() { docker run --rm --network container:storageperapp-bugpg -v "$SRC_MAIN":/repo:ro -v "$OUT":/out:ro -w /repo \
  -e DATABASE_URL=postgres://instant:instant@localhost:5432/instant "$@"; }
docker image inspect storageperapp-runner >/dev/null 2>&1 || docker build -q -t storageperapp-runner -f "$LAB/Dockerfile.runner" "$LAB" >/dev/null
run storageperapp-runner ./scripts/apply-migrations.sh | tail -1
echo "--- $bin, SERVER_SECRET set, empty database (expected: boots; the process is given 8 s)"
run -e SERVER_SECRET=0123456789abcdef0123456789abcdef -e PORT=8888 storageperapp-runner timeout 8 "/out/$bin/instant-server" 2>&1 | tail -4
echo "exit code: ${PIPESTATUS[0]} (124 = still running after 8 s, i.e. it booted)"
echo "--- $bin, no SERVER_SECRET, same database"
run -e PORT=8888 storageperapp-runner timeout 8 "/out/$bin/instant-server" 2>&1 | tail -2
echo "exit code: ${PIPESTATUS[0]}"
echo "--- $bin, SERVER_SECRET set again, now that the first boot created rust_server_config"
run -e SERVER_SECRET=0123456789abcdef0123456789abcdef -e PORT=8888 storageperapp-runner timeout 8 "/out/$bin/instant-server" 2>&1 | tail -2
echo "exit code: ${PIPESTATUS[0]}"
docker rm -f storageperapp-bugpg >/dev/null 2>&1
