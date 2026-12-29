#!/usr/bin/env bash
# lab/run-all.sh — one command, from scratch: builds the main and patch
# binaries, runs the repository's CI commands on both trees, the storage e2e
# scripts against MinIO and RustFS, the whole scenario matrix on both binaries
# and the three default stores, the quick set on Postgres 17, the direct
# reproductions of main's bugs, the latency benchmark and the wasm build of
# the Worker; then writes results/COMPARISON.md.
#
# A failing step never stops the run: each step's exit code and duration go
# to results/run-all/summary.tsv and its output to results/run-all/<step>.log.
# Skip parts with LAB_SKIP="cargo wasm bench" (words: build cargo e2e matrix
# pg17 bugs bench wasm).
set -uo pipefail
. "$(dirname "$0")/bin/env.sh"
cd "$LAB"
logs="$LAB/results/run-all"; mkdir -p "$logs"
summary="$logs/summary.tsv"; printf 'step\texit\tseconds\n' > "$summary"
skip() { [[ " ${LAB_SKIP:-} " == *" $1 "* ]]; }
step() { # step <name> <command…>
  local name="$1"; shift
  local t0; t0=$(date +%s)
  "$@" > "$logs/$name.log" 2>&1; local code=$?
  printf '%s\t%s\t%s\n' "$name" "$code" "$(( $(date +%s) - t0 ))" | tee -a "$summary"
}
all0=$(date +%s)

if ! skip build; then for b in main patch; do step "build-$b" bin/build "$b"; done; fi
if ! skip cargo; then
  for b in main patch; do
    step "fmt-$b" bin/cargo "$b" fmt --check
    step "clippy-$b" bin/cargo "$b" clippy --workspace --all-targets -- -D warnings
    step "unitdb-$b" bin/unitdb postgres:17 "$b"
    step "test-$b" bin/cargo "$b" test --workspace
  done
  docker rm -f storageperapp-unitpg >/dev/null 2>&1
fi
if ! skip e2e; then for b in main patch; do for s in minio rustfs; do step "e2e-$b-$s" bin/ci-e2e "$b" "$s"; done; done; fi
if ! skip matrix; then for b in main patch; do for p in disk s3 pg; do step "matrix-$b-$p" ./run.sh "$b" "$p"; done; done; fi
if ! skip pg17; then step "matrix-patch-disk-pg17" env LAB_ONLY=F16,F18,F20,F23,F26 ./run.sh patch disk postgres:17; fi
if ! skip bugs; then
  step "bugs-main-up" bin/up main disk
  step "bugs-main" bin/runner node /lab/bugs/repro.mjs
  step "bug-server-secret" bugs/server-secret.sh
fi
if ! skip bench; then step "bench" ./bench.sh disk s3; fi
if ! skip wasm; then step "wasm-patch" bin/worker-wasm patch; fi
bin/down >/dev/null 2>&1
docker run --rm -v "$LAB":/lab -w /lab node:22-bookworm node lib/compare.mjs | tee "$logs/compare.log"
docker run --rm -v "$LAB":/lab node:22-bookworm chown -R "$(id -u):$(id -g)" /lab/results
printf 'total\t-\t%s\n' "$(( $(date +%s) - all0 ))" | tee -a "$summary"
