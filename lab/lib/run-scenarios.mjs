// Runs every scenario file (or those matching LAB_ONLY, comma separated ids)
// and, with LAB_WRITE=1, writes results/<bin>-<profile>.tsv; one log per scenario.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
const BIN = process.env.BIN;
const PROFILE = process.env.LAB_PROFILE;
const only = (process.env.LAB_ONLY || "").split(",").filter(Boolean);
const files = readdirSync("/lab/scenarios")
  .filter((f) => f.endsWith(".mjs"))
  .filter((f) => !only.length || only.some((o) => f.startsWith(o)))
  .sort();
const suffix = process.env.LAB_SUFFIX || "";
const logDir = `/lab/results/logs/${BIN}-${PROFILE}${suffix}`;
mkdirSync(logDir, { recursive: true });
const header = "id\tresult\tI1\tI2\tI3\tseconds\tdetail\tnotes\ttitle";
const lines = [];
for (const f of files) {
  const id = f.split("-")[0];
  const res = spawnSync("node", [`/lab/scenarios/${f}`], { encoding: "utf8", timeout: 900_000, maxBuffer: 256 << 20 });
  const out = (res.stdout || "") + (res.stderr || "");
  writeFileSync(`${logDir}/${id}.log`, out);
  let line = out.split("\n").find((l) => l.startsWith("RESULT\t"));
  line = line ? line.slice(7) : `${id}\tFAIL\t-\t-\t-\t-\tscenario crashed or timed out (${res.signal || res.status})\t\t`;
  lines.push(line);
  const c = line.split("\t");
  console.log(`${c[0].padEnd(5)} ${c[1].padEnd(5)} I1=${c[2]} I2=${c[3]} I3=${c[4]} ${c[5]}s ${c[6] ? "— " + c[6].slice(0, 220) : ""}`);
}
// a partial run (LAB_ONLY) replaces only its own rows in an existing result file
const tsv = `/lab/results/${BIN}-${PROFILE}${suffix}.tsv`;
if (process.env.LAB_WRITE === "1") {
  let all = lines;
  if (only.length && existsSync(tsv)) {
    const fresh = new Map(lines.map((l) => [l.split("\t")[0], l]));
    all = readFileSync(tsv, "utf8").trim().split("\n").slice(1).map((l) => fresh.get(l.split("\t")[0]) ?? l);
    for (const [id, l] of fresh) if (!all.includes(l)) all.push(l), void id;
    all.sort();
  }
  writeFileSync(tsv, [header, ...all].join("\n") + "\n");
}
