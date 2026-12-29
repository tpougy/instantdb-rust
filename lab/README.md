# Lab: per-app storage destinations

A Docker Compose lab that runs the unpatched server (`main`, commit dfae811)
and the patched one (`storage-destinations`) through the same failure
scenarios, and checks three invariants after each one:

- **I1** every `$files` row has its object;
- **I2** every object has a `$files` row or a row in the sweep queue;
- **I3** no object is in a store other than the one its owner marker names.

It is not part of the product and is not meant to be merged: it lives on its
own branch so the pull request's diff stays small.

## What it starts

Compose project `storageperapp`; every container, volume, network and image
it creates has that prefix. No port is published on the host.

| Service | Image | Role |
|---|---|---|
| `pg` | `postgres:18.6` (or the image given to `run.sh`) | the shared database |
| `rustfs` | RustFS 1.0.5, pinned by digest | S3 store of the destination `rfs` |
| `minio` | the MinIO image the repository's CI uses | default bucket of the `s3` profile and the destination `mio` (`PRESIGN=0`) |
| `toxiproxy` | Toxiproxy 2.12.0, pinned by digest | sits between the nodes and both stores and between node1 and Postgres: outages, latency, bandwidth |
| `blackhole` | the runner image | a TCP server that accepts connections and never answers: the store that went silent (F33) |
| `node1`, `node2` | the binary under test | two nodes with the destinations (`rfs`, `mio`, `badbucket`, `badkey`) |
| `node3` | the same binary | a node with no destination: the mixed fleet |
| `runner` | Node 22 + psql + docker CLI | runs the scenarios; has the Docker socket to restart and kill nodes |

The default store of the three nodes is chosen by the profile: `disk`, `s3`
or `pg`. Sweep and hard-delete graces are 0 and both sweepers run every
second, so deletions are observable.

## Requirements

Docker with Compose v2, about 12 GB of free memory and 25 GB of disk for the
first run (the Rust build is capped at 10 CPUs and 10 GB: `BUILD_CPUS`,
`BUILD_MEM`). Nothing is installed on the host. Scripts are bash.

## One command

```bash
lab/run-all.sh
```

Builds both binaries, runs `cargo fmt --check`, `cargo clippy --workspace
--all-targets -- -D warnings` and `cargo test --workspace` on both trees
(Postgres 17, like CI), the repository's storage e2e scripts against MinIO and
against RustFS, the scenario matrix (2 binaries × 3 default stores), a subset
on Postgres 17, the direct reproductions of main's bugs, the latency
benchmark and the wasm build of the Worker. A failing step does not stop the
run. `LAB_SKIP="wasm bench"` skips parts (`build cargo e2e matrix pg17 bugs
bench wasm`).

Output:

- `results/run-all/summary.tsv`: every step with its exit code and seconds;
- `results/run-all/<step>.log`: the step's output;
- `results/<binary>-<profile>.tsv`: one line per scenario (result, the three
  invariants, what failed, notes);
- `results/logs/<binary>-<profile>/Fxx.log`: every assertion of a scenario,
  and `node*.log`, the server logs of that run;
- `results/COMPARISON.md`: main next to the patch;
- `results/bench-<binary>-<profile>.tsv`: latency.

## Pieces

```bash
lab/bin/build patch                 # build one binary (main | patch)
lab/bin/up patch disk               # start the lab (disk | s3 | pg) [postgres image]
lab/run.sh patch s3                 # start it and run every scenario
LAB_ONLY=F26,F32 lab/run.sh patch disk
lab/bin/runner node /lab/scenarios/F32-dead-destination-does-not-block.mjs
lab/bin/ci-e2e patch rustfs         # the storage steps of CI, locally (minio | rustfs)
lab/bin/cargo patch test --workspace   # after lab/bin/unitdb
lab/bugs/server-secret.sh main
lab/bench.sh disk s3
lab/bin/worker-wasm patch
```

Clean up: `lab/bin/down` removes the containers, the network and the data
volumes. `docker volume ls -q | grep '^storageperapp'` then lists the build
caches (`storageperapp-cargo`, `storageperapp-target-*`,
`storageperapp-worker-home`) to remove by name, and
`docker rmi storageperapp-rust storageperapp-runner` the two images.

## Reading a result

A scenario is `PASS` when all its assertions hold and the three invariants
hold at the end; `N/A` when it needs something the run does not have (named
destinations on main, an S3 default store on the disk profile). A `FAIL` is
recorded as it happened: several are expected, because the scenario shows a
bug of main (F09 to F11, F13, F14), an operation the design declares
unsupported (F31) or a documented limitation (F29). `docs/FINDINGS.md` goes
through them.

Scenarios: F01–F03 receiving the upload, F04–F08 writing to the store,
F09–F12 between store and database, F13–F14 concurrency, F15–F16 deletion,
F17–F19 switching an app's destination, F20–F25 configuration and fleet,
F26 rollback to main and back, F27–F32 operation (same bucket name, SDK and
CLI, download shape, default S3 presign, a destination name repointed, a dead
destination and the sweeper), F33–F35 what a review of the patch added (a
destination that accepts connections and never answers, the response headers
of a redirected download, a presigning S3 node without destinations). F00 is the checker's own self-test: it plants
one violation of each invariant and expects the checker to find it.

## Documents

- `docs/DECISIONS.md`: why the patch has this shape, and what was turned down.
- `docs/FINDINGS.md`: results and measurements, and what an adversarial
  review of the patch found and what was done about each finding.
- `docs/MAIN-BUGS.md`: bugs of main reproduced here, with commands.
- `docs/LIMITATIONS.md`: what is not covered.
