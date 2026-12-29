// Per-app storage destinations test: nodes booted with two named S3
// destinations (S3_DESTINATIONS=alpha,beta; beta with S3_DEST_BETA_PRESIGN=0)
// on top of a non-S3 default backend. Binds apps to destinations with SQL
// only, and talks to the buckets directly with its own SigV4 signer to prove
// where every object was written, read from and deleted.
//
// Usage: node storage-destinations-test.mjs   (creates its own apps)
// Env:   NODE1_URL / NODE2_URL (two nodes with both destinations; defaults
//        http://localhost:8878 / :8879), PLAIN_NODE_URL (a node without
//        destinations, default http://localhost:8888), S3_NODE_URL (optional:
//        a node whose default backend is S3 with presigning, plus the same
//        destinations), S3_ENDPOINT (default http://localhost:9000),
//        ALPHA_BUCKET / BETA_BUCKET (instant-rust-alpha / instant-rust-beta),
//        S3_BUCKET (the S3 node's default bucket, instant-rust-bucket),
//        AWS_REGION (us-east-1), AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
//        (minioadmin), DATABASE_URL.
//        The sweeper checks require INSTANT_STORAGE_SWEEP_GRACE_HOURS=0,
//        INSTANT_HARD_DELETE_GRACE_HOURS=0 and short sweep intervals on the
//        nodes with destinations (CI boots them that way).
import { createHash, createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NODE1 = process.env.NODE1_URL || "http://localhost:8878";
const NODE2 = process.env.NODE2_URL || "http://localhost:8879";
const PLAIN_NODE = process.env.PLAIN_NODE_URL || "http://localhost:8888";
const S3_NODE = process.env.S3_NODE_URL;
const S3_ENDPOINT = (process.env.S3_ENDPOINT || "http://localhost:9000").replace(/\/$/, "");
const BUCKETS = {
  alpha: process.env.ALPHA_BUCKET || "instant-rust-alpha",
  beta: process.env.BETA_BUCKET || "instant-rust-beta",
  default: process.env.S3_BUCKET || "instant-rust-bucket",
};
const REGION = process.env.AWS_REGION || "us-east-1";
const AK = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const SK = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";
const DB = process.env.DATABASE_URL || "postgres://instant:instant@localhost:5432/instant";
const NOT_CONFIGURED = "storage destination is not configured on this server";

const assert = (c, m) => {
  if (!c) throw new Error("ASSERT FAILED: " + m);
  console.log("ok:", m);
};
const uuid = () => crypto.randomUUID();
const psql = (sql) => execFileSync("psql", [DB, "-tA", "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (what, pred, ms = 30000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await pred()) return;
    await sleep(500);
  }
  throw new Error("timed out waiting for " + what);
};

// ---------------------------------------------------------------------------
// independent SigV4 signer (header auth) for talking to the buckets directly

const sha256 = (d) => createHash("sha256").update(d).digest("hex");
const hmac = (k, d) => createHmac("sha256", k).update(d).digest();
async function s3(bucket, method, key) {
  const url = new URL(`${S3_ENDPOINT}/${BUCKETS[bucket]}/${key}`);
  const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const short = now.slice(0, 8);
  const payloadHash = sha256("");
  const h = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": now };
  const keys = Object.keys(h).sort();
  const canonical = [method, url.pathname, "", ...keys.map((k) => `${k}:${h[k]}`), "", keys.join(";"), payloadHash].join("\n");
  const scope = `${short}/${REGION}/s3/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", now, scope, sha256(canonical)].join("\n");
  const kSign = hmac(hmac(hmac(hmac(`AWS4${SK}`, short), REGION), "s3"), "aws4_request");
  const sig = createHmac("sha256", kSign).update(sts).digest("hex");
  const { host: _h, ...send } = h;
  return fetch(url, {
    method,
    headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${AK}/${scope}, SignedHeaders=${keys.join(";")}, Signature=${sig}` },
  });
}
// legacy location-id->bin: (mod (Math/abs (.hashCode s)) 10)
function javaHashBin(s) {
  let h = 0;
  for (const c of s) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  const abs = h === -2147483648 ? h : Math.abs(h);
  return ((abs % 10) + 10) % 10;
}
const objectKey = (app, loc) => `${app.id}/${javaHashBin(loc)}/${loc}`;
const inBucket = async (bucket, app, loc) => (await s3(bucket, "HEAD", objectKey(app, loc))).status === 200;

// ---------------------------------------------------------------------------
// server helpers

const scripts = path.dirname(fileURLToPath(import.meta.url));
function createApp(title) {
  const out = execFileSync(path.join(scripts, "create-app.sh"), [title], { env: { ...process.env, DATABASE_URL: DB } }).toString();
  return { id: out.match(/^app_id=(.+)$/m)[1], token: out.match(/^admin_token=(.+)$/m)[1] };
}
const headers = (app) => ({ "app-id": app.id, authorization: `Bearer ${app.token}` });
async function upload(base, app, filePath, body) {
  const res = await fetch(`${base}/admin/storage/upload?app_id=${app.id}`, {
    method: "PUT",
    headers: { ...headers(app), path: filePath, "content-type": "text/plain" },
    body,
  });
  const json = await res.json();
  return { status: res.status, body: json, loc: json?.data?.["location-id"], id: json?.data?.id };
}
async function files(base, app) {
  const res = await fetch(`${base}/admin/query?app_id=${app.id}`, {
    method: "POST",
    headers: { ...headers(app), "content-type": "application/json" },
    body: JSON.stringify({ query: { $files: {} } }),
  });
  return (await res.json()).$files;
}
const fileRow = async (base, app, filePath) => (await files(base, app)).find((f) => f.path === filePath);
// the url a file is served at, through another node
const through = (base, url) => base + new URL(url).pathname + new URL(url).search;
const marker = (app, loc) => psql(`SELECT backend || '/' || bucket FROM rust_file_backends WHERE app_id = '${app.id}' AND location_id = '${loc}'`);
// what an operator runs: bind an app to a destination, or back to the default
const assign = (app, destination) =>
  psql(
    destination
      ? `INSERT INTO rust_app_storage (app_id, destination) VALUES ('${app.id}', '${destination}')
         ON CONFLICT (app_id) DO UPDATE SET destination = EXCLUDED.destination`
      : `DELETE FROM rust_app_storage WHERE app_id = '${app.id}'`,
  );

// ---------------------------------------------------------------------------
// 1. an app without a row uses the node's default store, as before

const app = createApp("storage destinations");
const first = await upload(NODE1, app, "dest/default-1.txt", "default one");
assert(first.status === 200 && first.loc, "upload of an app without a rust_app_storage row");
assert(!(await inBucket("alpha", app, first.loc)) && !(await inBucket("beta", app, first.loc)), "its object is in no named destination");
const firstRow = await fileRow(NODE2, app, "dest/default-1.txt");
assert((await (await fetch(through(NODE2, firstRow.url))).text()) === "default one", "and is served from the default store");

// 2. one INSERT, no restart: the next upload, on the other node, goes to alpha
assign(app, "alpha");
const inAlpha = await upload(NODE2, app, "dest/alpha-1.txt", "alpha one");
assert(inAlpha.status === 200, "upload right after binding the app to alpha, through the other node");
const head = await s3("alpha", "HEAD", objectKey(app, inAlpha.loc));
assert(head.status === 200, `object exists in alpha at the legacy key ${objectKey(app, inAlpha.loc)}`);
assert(head.headers.get("content-type") === "text/plain", "with the upload's content-type");
assert(!(await inBucket("beta", app, inAlpha.loc)), "and not in beta");
assert(marker(app, inAlpha.loc) === "destination/alpha", "its owner marker names the destination");

// 3. $files.url goes through /storage/serve, which redirects to the destination
const alphaRow = await fileRow(NODE1, app, "dest/alpha-1.txt");
assert(new URL(alphaRow.url).pathname.startsWith("/storage/serve/"), "$files.url is a /storage/serve url");
const redirect = await fetch(alphaRow.url, { redirect: "manual" });
assert(redirect.status === 307, "which answers 307");
const location = redirect.headers.get("location") ?? "";
assert(location.startsWith(`${S3_ENDPOINT}/${BUCKETS.alpha}/${app.id}/`), "to a presigned url of the destination's bucket");
assert(/T000000Z$/.test(new URL(location).searchParams.get("X-Amz-Date")), "signed for the day-bucketed instant");
assert((await (await fetch(alphaRow.url)).text()) === "alpha one", "following it returns the bytes");

// 4. the file written before the binding is still readable
assert((await (await fetch(through(NODE1, firstRow.url))).text()) === "default one", "the earlier default-store file is still readable");

// 5. reassign to beta (PRESIGN=0): written there, served through the node
assign(app, "beta");
const inBeta = await upload(NODE1, app, "dest/beta-1.txt", "beta one");
assert(inBeta.status === 200 && (await inBucket("beta", app, inBeta.loc)), "after UPDATE to beta, the upload lands in beta");
assert(!(await inBucket("alpha", app, inBeta.loc)), "and not in alpha");
const betaRow = await fileRow(NODE2, app, "dest/beta-1.txt");
const proxied = await fetch(betaRow.url, { redirect: "manual" });
assert(proxied.status === 200 && (await proxied.text()) === "beta one", "a destination with PRESIGN=0 is served by the node, without redirect");

// 6. back to alpha, then back to the default: five files in three stores, all readable from both nodes
assign(app, "alpha");
const inAlpha2 = await upload(NODE2, app, "dest/alpha-2.txt", "alpha two");
assign(app, null);
const last = await upload(NODE1, app, "dest/default-2.txt", "default two");
assert(inAlpha2.status === 200 && (await inBucket("alpha", app, inAlpha2.loc)), "alpha again");
assert(last.status === 200 && !(await inBucket("alpha", app, last.loc)) && !(await inBucket("beta", app, last.loc)), "after deleting the row, uploads are back in the default store");
const expected = { "dest/default-1.txt": "default one", "dest/alpha-1.txt": "alpha one", "dest/beta-1.txt": "beta one", "dest/alpha-2.txt": "alpha two", "dest/default-2.txt": "default two" };
for (const node of [NODE1, NODE2]) {
  const all = await files(node, app);
  let ok = 0;
  for (const f of all) if ((await (await fetch(through(node, f.url))).text()) === expected[f.path]) ok++;
  assert(all.length === 5 && ok === 5, `all five files are readable through ${node}`);
}

// 7. replacing a file follows the old blob to the store it was written to
const replaced = await upload(NODE1, app, "dest/alpha-1.txt", "alpha one, replaced");
assert(replaced.status === 200 && !(await inBucket("alpha", app, replaced.loc)), "the replacement goes to the app's current (default) store");
assert(!(await inBucket("alpha", app, inAlpha.loc)), "and the replaced object is deleted from alpha");

// 8. deleting a file deletes it where it was written
const del = await fetch(`${NODE2}/admin/storage/files?app_id=${app.id}&filename=${encodeURIComponent("dest/beta-1.txt")}`, { method: "DELETE", headers: headers(app) });
assert(del.status === 200 && !(await inBucket("beta", app, inBeta.loc)), "the storage delete route removes the object from beta");

// 9. a row that names a destination no node has fails loudly and writes nothing
assign(app, "nope");
const refused = await upload(NODE1, app, "dest/refused.txt", "never stored");
assert(refused.status === 500 && refused.body.message === NOT_CONFIGURED, "upload for an unknown destination: 500 with an explicit message");
assert((await files(NODE1, app)).length === 4, "no $files row was created");
assert((await (await fetch(through(NODE1, firstRow.url))).text()) === "default one", "files written earlier stay readable");
let rejected = false;
try {
  psql(`INSERT INTO rust_app_storage (app_id, destination) VALUES ('${uuid()}', 'Not Valid')`);
} catch {
  rejected = true;
}
assert(rejected, "the table refuses a name that could not be a destination");
assign(app, null);

// 10. a node without the destination never falls back to its default store
const mixed = createApp("storage destinations, mixed fleet");
assign(mixed, "alpha");
const kept = await upload(NODE1, mixed, "dest/kept.txt", "kept");
const viaPlain = await upload(PLAIN_NODE, mixed, "dest/plain.txt", "never stored");
assert(viaPlain.status === 500 && viaPlain.body.message === NOT_CONFIGURED, "upload through a node without the destination: 500 with the same message");
const keptRow = await fileRow(NODE1, mixed, "dest/kept.txt");
assert((await fetch(through(PLAIN_NODE, keptRow.url), { redirect: "manual" })).status === 500, "and it answers 500, not 404, for a file that lives in the destination");

// 11. the sweeper deletes a destination's objects (a transact delete skips the synchronous delete)
const swept = await upload(NODE1, mixed, "dest/swept.txt", "swept");
assert(await inBucket("alpha", mixed, swept.loc), "sweeper test object exists in alpha");
const tx = await fetch(`${NODE1}/admin/transact?app_id=${mixed.id}`, {
  method: "POST",
  headers: { ...headers(mixed), "content-type": "application/json" },
  body: JSON.stringify({ steps: [["delete", "$files", swept.id]] }),
});
assert(tx.status === 200, "delete the $files entity with a transaction");
await waitFor("the sweeper to delete the object from alpha", async () => {
  const left = psql(`SELECT (SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${mixed.id}' AND location_id = '${swept.loc}')
                          + (SELECT count(*) FROM rust_file_backends WHERE app_id = '${mixed.id}' AND location_id = '${swept.loc}')`);
  return left === "0" && !(await inBucket("alpha", mixed, swept.loc));
});
assert(true, "the sweeper deleted the object from alpha and removed its queue row and marker");

// 12. hard-deleting an app cleans its objects out of the destination
const doomed = createApp("storage destinations, hard delete");
assign(doomed, "alpha");
const d1 = await upload(NODE1, doomed, "dest/d1.txt", "one");
const d2 = await upload(NODE2, doomed, "dest/d2.txt", "two");
assert((await inBucket("alpha", doomed, d1.loc)) && (await inBucket("alpha", doomed, d2.loc)), "two objects in alpha before the purge");
psql(`UPDATE apps SET deletion_marked_at = now() WHERE id = '${doomed.id}'`);
await waitFor("the hard-delete sweeper to purge the app", async () => psql(`SELECT count(*) FROM apps WHERE id = '${doomed.id}'`) === "0");
await waitFor("the storage sweeper to delete the purged app's objects", async () => !(await inBucket("alpha", doomed, d1.loc)) && !(await inBucket("alpha", doomed, d2.loc)));
assert(true, "the purged app's objects are gone from alpha");
assert(psql(`SELECT count(*) FROM rust_app_storage WHERE app_id = '${doomed.id}'`) === "0", "and so is its rust_app_storage row");
assert(await inBucket("alpha", mixed, kept.loc), "another app's object in the same destination is untouched");

// 13. a presigning S3 node that also has destinations serves its default bucket through the redirect
if (S3_NODE) {
  const plain = createApp("storage destinations, s3 default");
  const up = await upload(S3_NODE, plain, "dest/s3-default.txt", "default bucket");
  assert(up.status === 200 && (await inBucket("default", plain, up.loc)), "unbound app on the S3 node: object in the default bucket");
  const row = await fileRow(S3_NODE, plain, "dest/s3-default.txt");
  assert(new URL(row.url).pathname.startsWith("/storage/serve/"), "its $files.url goes through /storage/serve");
  const res = await fetch(row.url, { redirect: "manual" });
  assert(res.status === 307 && (res.headers.get("location") ?? "").startsWith(`${S3_ENDPOINT}/${BUCKETS.default}/`), "which redirects to the default bucket's presigned url");
  assert((await (await fetch(row.url)).text()) === "default bucket", "and the bytes come back");
}

console.log("STORAGE DESTINATIONS TEST PASSED");
