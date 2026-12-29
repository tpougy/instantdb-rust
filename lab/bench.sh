#!/usr/bin/env bash
# lab/bench.sh [profiles…]: upload/download latency on main and on the patch
# (default: disk and s3). Results in results/bench-<bin>-<profile>.tsv.
set -euo pipefail
. "$(dirname "$0")/bin/env.sh"
[ $# -gt 0 ] || set -- disk s3
for profile in "$@"; do
  for bin in main patch; do
    "$LAB/bin/up" "$bin" "$profile" >/dev/null
    "$LAB/bin/runner" env LAB_WRITE=1 node /lab/bench/latency.mjs
  done
done
"$LAB/bin/runner" chown -R "$(id -u):$(id -g)" /lab/results
