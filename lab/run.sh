#!/usr/bin/env bash
# lab/run.sh <main|patch> <disk|s3|pg> [PG_IMAGE]
# Brings the lab up with that binary and default-store profile, runs every
# scenario (or LAB_ONLY=F16,F18…), and writes results/<bin>-<profile>.tsv.
set -euo pipefail
. "$(dirname "$0")/bin/env.sh"
bin="$1"; profile="$2"; pg="${3:-postgres:18.6}"
"$LAB/bin/up" "$bin" "$profile" "$pg"
"$LAB/bin/sdk"
suffix=""; [ "$pg" = "postgres:18.6" ] || suffix="-${pg//[^a-z0-9]/}"
start=$(date +%s)
LAB_SUFFIX="$suffix" LAB_WRITE=1 "$LAB/bin/runner" env LAB_SUFFIX="$suffix" LAB_WRITE=1 node /lab/lib/run-scenarios.mjs
"$LAB/bin/runner" chown -R "$(id -u):$(id -g)" /lab/results
mkdir -p "$LAB/results/logs/$bin-$profile$suffix"
for n in node1 node2 node3; do
  docker logs "storageperapp-$n-1" > "$LAB/results/logs/$bin-$profile$suffix/$n.log" 2>&1 || true
done
echo "run $bin $profile$suffix: $(( $(date +%s) - start )) s"
