// Upload and download latency: N sequential 100 kB files per target through
// node1 (upload) and node2 (download, following redirects). One warm-up
// round is discarded. Prints one TSV line per target and operation.
import { writeFileSync } from "node:fs";
import * as L from "../lib/lab.mjs";

const N = Number(process.env.BENCH_N || 200);
const SIZE = Number(process.env.BENCH_SIZE || 100_000);
const body = L.bytes(SIZE);
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];
const stat = (xs) => `${pct(xs, 50).toFixed(1)}\t${pct(xs, 95).toFixed(1)}\t${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1)}\t${Math.max(...xs).toFixed(1)}`;

const targets = [{ label: `default (${L.PROFILE})`, dest: null }];
if (L.IS_PATCH) targets.push({ label: "destination rfs (redirect to presigned)", dest: "rfs" }, { label: "destination mio (PRESIGN=0, proxied)", dest: "mio" });

const lines = ["bin\tprofile\ttarget\toperation\tn\tp50_ms\tp95_ms\tmean_ms\tmax_ms"];
for (const tg of targets) {
  const app = L.createApp(`bench ${tg.label}`);
  if (tg.dest) L.assign(app, tg.dest);
  for (let i = 0; i < 10; i++) await L.upload(L.N1, app, `warm-${i}.bin`, body);
  const up = [];
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await L.upload(L.N1, app, `f-${i}.bin`, body);
    up.push(performance.now() - t0);
    if (r.status !== 200) throw new Error(`upload ${i} on ${tg.label}: ${r.status}`);
  }
  const files = (await L.listFiles(L.N2, app)).filter((f) => f.path.startsWith("f-"));
  if (files.length !== N) throw new Error(`expected ${N} files, got ${files.length}`);
  for (const f of files.slice(0, 10)) await fetch(f.url).then((r) => r.arrayBuffer());
  const down = [];
  let hops = "";
  for (const f of files) {
    const t0 = performance.now();
    const r = await fetch(f.url);
    const buf = await r.arrayBuffer();
    down.push(performance.now() - t0);
    if (r.status !== 200 || buf.byteLength !== SIZE) throw new Error(`download on ${tg.label}: ${r.status}, ${buf.byteLength} bytes`);
    hops = r.redirected ? "1 redirect" : "direct";
  }
  const kind = new URL(files[0].url).pathname.startsWith("/storage/serve/") ? "/storage/serve" : "presigned url";
  lines.push(`${L.BIN}\t${L.PROFILE}\t${tg.label}\tupload ${SIZE / 1000} kB\t${N}\t${stat(up)}`);
  lines.push(`${L.BIN}\t${L.PROFILE}\t${tg.label}\tdownload (${kind}, ${hops})\t${N}\t${stat(down)}`);
}
console.log(lines.join("\n"));
if (process.env.LAB_WRITE === "1") writeFileSync(`/lab/results/bench-${L.BIN}-${L.PROFILE}.tsv`, lines.join("\n") + "\n");
