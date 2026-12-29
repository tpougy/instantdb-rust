// Helpers shared by the lab scenarios. Runs inside the `runner` container:
// talks to the nodes over the Compose network, to Postgres with psql, to the
// S3 emulators directly (never through Toxiproxy) with its own SigV4 signer,
// and to Docker through the mounted socket.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";

export const BIN = process.env.BIN || "patch";
export const PROFILE = process.env.LAB_PROFILE || "disk";
export const DB = process.env.DATABASE_URL || "postgres://instant:instant@pg:5432/instant";
export const SLOW = process.env.LAB_SLOW === "1";
export const NODES = { node1: "http://node1:8888", node2: "http://node2:8888", node3: "http://node3:8888" };
export const N1 = NODES.node1;
export const N2 = NODES.node2;
export const N3 = NODES.node3;
export const NOT_CONFIGURED = "storage destination is not configured on this server";

export const STORES = {
  rfs: { endpoint: "http://rustfs:9000", bucket: "media", ak: "labrustfs", sk: "labrustfssecret", proxy: "rustfs" },
  rfs2: { endpoint: "http://rustfs:9000", bucket: "media2", ak: "labrustfs", sk: "labrustfssecret", proxy: "rustfs" },
  mio: { endpoint: "http://minio:9000", bucket: "media", ak: "minioadmin", sk: "minioadmin", proxy: "minio" },
  default: { endpoint: "http://minio:9000", bucket: "default-bucket", ak: "minioadmin", sk: "minioadmin", proxy: "minio" },
};
const REGION = "us-east-1";

export const uuid = () => randomUUID();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(what, pred, ms = 30000, every = 500) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try {
      if (await pred()) return true;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${last.message})` : ""}`);
}

// ---------------------------------------------------------------------------
// postgres

export function psql(sql, db = DB) {
  return execFileSync("psql", [db, "-tA", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-q", "-c", sql], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 << 20,
  })
    .toString()
    .trim();
}
export const rows = (sql) => {
  const out = psql(sql);
  return out === "" ? [] : out.split("\n").map((l) => l.split("\t"));
};
/** psql that returns the error text instead of throwing. */
export function tryPsql(sql) {
  try {
    return { ok: true, out: psql(sql) };
  } catch (e) {
    return { ok: false, out: String(e.stderr || e.message) };
  }
}
export const IS_PATCH = psql("SELECT to_regclass('rust_app_storage') IS NOT NULL") === "t";

// The nodes boot without SERVER_SECRET and share the secret the first one
// generated and stored (setting SERVER_SECRET on an empty database does not
// boot on main: see docs/MAIN-BUGS.md).
let secret;
export const serverSecret = () => (secret ??= psql("SELECT value FROM rust_server_config WHERE key = 'server_secret'"));

let locAttr;
export function filesLocationAttr() {
  locAttr ??= psql(
    `SELECT a.id FROM attrs a JOIN idents i ON i.id = a.forward_ident
      WHERE i.etype = '$files' AND i.label = 'location-id' LIMIT 1`,
  );
  return locAttr;
}

// ---------------------------------------------------------------------------
// apps and the storage API

export function createApp(title = "lab") {
  const appId = uuid();
  const token = uuid();
  const userId = uuid();
  psql(
    `INSERT INTO instant_users (id, email) VALUES ('${userId}', 'lab-${userId}@example.com');
     INSERT INTO apps (id, creator_id, title) VALUES ('${appId}', '${userId}', '${title}');
     INSERT INTO app_admin_tokens (app_id, token) VALUES ('${appId}', '${token}');`,
  );
  return { appId, token, title };
}
const hdr = (app) => ({ "app-id": app.appId, authorization: `Bearer ${app.token}` });

async function json(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
export async function upload(node, app, path, body, headers = {}, opts = {}) {
  try {
    const res = await fetch(`${node}/admin/storage/upload?app_id=${app.appId}`, {
      method: "PUT",
      headers: { ...hdr(app), path, "content-type": "text/plain", ...headers },
      body,
      signal: opts.signal,
    });
    const b = await json(res);
    return { status: res.status, body: b, loc: b?.data?.["location-id"], id: b?.data?.id };
  } catch (e) {
    return { status: 0, body: { error: String(e.cause?.code || e.cause?.message || e.message) } };
  }
}
export async function del(node, app, path) {
  try {
    const res = await fetch(`${node}/admin/storage/files?app_id=${app.appId}&filename=${encodeURIComponent(path)}`, {
      method: "DELETE",
      headers: hdr(app),
    });
    return { status: res.status, body: await json(res) };
  } catch (e) {
    return { status: 0, body: { error: String(e.message) } };
  }
}
export async function query(node, app, q) {
  const res = await fetch(`${node}/admin/query?app_id=${app.appId}`, {
    method: "POST",
    headers: { ...hdr(app), "content-type": "application/json" },
    body: JSON.stringify({ query: q }),
  });
  return json(res);
}
export async function transact(node, app, steps) {
  const res = await fetch(`${node}/admin/transact?app_id=${app.appId}`, {
    method: "POST",
    headers: { ...hdr(app), "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  return { status: res.status, body: await json(res) };
}
export const listFiles = async (node, app) => (await query(node, app, { $files: {} })).$files ?? [];
export const fileRow = async (node, app, path) => (await listFiles(node, app)).find((f) => f.path === path);
/** Delete a `$files` entity without the synchronous blob delete (what a client transact does). */
export const deleteEntity = (node, app, id) => transact(node, app, [["delete", "$files", id]]);

export async function download(url, opts = {}) {
  try {
    const res = await fetch(url, opts);
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buf, text: buf.toString() };
  } catch (e) {
    return { status: 0, headers: new Headers(), buf: Buffer.alloc(0), text: "", error: String(e.cause?.code || e.message) };
  }
}
/** A file's url as `node` serves it (rewrites the origin of a /storage/serve url). */
export function via(node, url) {
  const u = new URL(url);
  if (!u.pathname.startsWith("/storage/serve/")) return url;
  return node + u.pathname + u.search;
}
/** The `/storage/serve` url of a blob, signed like the server does, for any day. */
export function serveUrl(node, appId, loc, day = Math.floor(Date.now() / 86_400_000)) {
  const mac = createHmac("sha256", serverSecret());
  mac.update(Buffer.from(appId.replace(/-/g, ""), "hex"));
  mac.update(loc);
  const d = Buffer.alloc(8);
  d.writeBigInt64BE(BigInt(day));
  mac.update(d);
  return `${node}/storage/serve/${appId}/${loc}?d=${day}&sig=${mac.digest("hex")}`;
}

/** Bind an app to a named destination by SQL, or back to the default with null. */
export function assign(app, destination) {
  if (destination == null) return psql(`DELETE FROM rust_app_storage WHERE app_id = '${app.appId}'`);
  return psql(
    `INSERT INTO rust_app_storage (app_id, destination) VALUES ('${app.appId}', '${destination}')
     ON CONFLICT (app_id) DO UPDATE SET destination = EXCLUDED.destination`,
  );
}
export const marker = (app, loc) => {
  const r = rows(`SELECT backend, bucket FROM rust_file_backends WHERE app_id = '${app.appId}' AND location_id = '${loc}'`);
  return r.length ? `${r[0][0]}/${r[0][1] ?? ""}` : null;
};
export const queued = (app, loc) =>
  Number(
    psql(
      `SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${app.appId}'` + (loc ? ` AND location_id = '${loc}'` : ""),
    ),
  );

// ---------------------------------------------------------------------------
// S3, straight to the emulator (independent SigV4 signer, header auth)

const sha256 = (d) => createHash("sha256").update(d).digest("hex");
const hmac = (k, d) => createHmac("sha256", k).update(d).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export async function s3raw(storeName, method, path, { body, headers = {}, query = {} } = {}) {
  const st = STORES[storeName];
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(query[k])}`)
    .join("&");
  const url = new URL(`${st.endpoint}${path}${qs ? "?" + qs : ""}`);
  const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const short = now.slice(0, 8);
  const payloadHash = sha256(body ?? "");
  const h = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": now,
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  };
  const keys = Object.keys(h).sort();
  const canonical = [method, url.pathname, qs, ...keys.map((k) => `${k}:${h[k]}`), "", keys.join(";"), payloadHash].join("\n");
  const scope = `${short}/${REGION}/s3/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", now, scope, sha256(canonical)].join("\n");
  const kSign = hmac(hmac(hmac(hmac(`AWS4${st.sk}`, short), REGION), "s3"), "aws4_request");
  const sig = createHmac("sha256", kSign).update(sts).digest("hex");
  const { host: _h, ...send } = h;
  return fetch(url, {
    method,
    headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${st.ak}/${scope}, SignedHeaders=${keys.join(";")}, Signature=${sig}` },
    body,
  });
}
export const s3 = (store, method, key, opts) => s3raw(store, method, `/${STORES[store].bucket}/${key}`, opts);
export async function bucketExists(store) {
  return (await s3raw(store, "HEAD", `/${STORES[store].bucket}`)).status === 200;
}
export async function makeBucket(store) {
  const res = await s3raw(store, "PUT", `/${STORES[store].bucket}`);
  if (![200, 409].includes(res.status)) throw new Error(`create bucket ${store}: ${res.status} ${await res.text()}`);
}
/** Keys in a store's bucket under `prefix` ([] when the bucket does not exist). */
export async function listObjects(store, prefix = "") {
  const keys = [];
  let token;
  for (;;) {
    const query = { "list-type": "2", prefix };
    if (token) query["continuation-token"] = token;
    const res = await s3raw(store, "GET", `/${STORES[store].bucket}`, { query });
    const xml = await res.text();
    if (res.status === 404) return keys;
    if (res.status !== 200) throw new Error(`list ${store}: ${res.status} ${xml.slice(0, 200)}`);
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !next) return keys;
    token = next[1];
  }
}
// legacy location-id -> bin: (mod (Math/abs (.hashCode s)) 10)
function javaHashBin(s) {
  let h = 0;
  for (const c of s) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  const abs = h === -2147483648 ? h : Math.abs(h);
  return ((abs % 10) + 10) % 10;
}
export const objectKey = (appId, loc) => `${appId}/${javaHashBin(loc)}/${loc}`;
export const hasObject = async (store, appId, loc) => (await s3(store, "HEAD", objectKey(appId, loc))).status === 200;

// ---------------------------------------------------------------------------
// Toxiproxy

const TOXI = "http://toxiproxy:8474";
export async function toxic(proxy, spec) {
  const res = await fetch(`${TOXI}/proxies/${proxy}/toxics`, { method: "POST", body: JSON.stringify(spec) });
  if (!res.ok) throw new Error(`toxic ${proxy}: ${res.status} ${await res.text()}`);
}
export async function proxyEnabled(proxy, enabled) {
  const res = await fetch(`${TOXI}/proxies/${proxy}`, { method: "POST", body: JSON.stringify({ enabled }) });
  if (!res.ok) throw new Error(`proxy ${proxy}: ${res.status} ${await res.text()}`);
}
export async function resetToxics() {
  await fetch(`${TOXI}/reset`, { method: "POST" });
}

// ---------------------------------------------------------------------------
// Docker (through the mounted socket) and node control

export function docker(...args) {
  return execFileSync("docker", args, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}
export const container = (svc) => `storageperapp-${svc}-1`;
export async function healthy(node, ms = 60000) {
  await waitFor(`${node} /health`, async () => (await fetch(`${NODES[node]}/health`)).ok, ms, 300);
}
/** Restart a node with extra environment (or a different binary: {BIN: "main"}). */
export async function reconfigure(node, env) {
  const file = `/ctl/${node}.env`;
  if (env) writeFileSync(file, Object.entries(env).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n");
  else if (existsSync(file)) rmSync(file);
  docker("restart", "-t", "5", container(node));
  await healthy(node);
}
export const overridden = () => (existsSync("/ctl") ? readdirSync("/ctl").filter((f) => f.endsWith(".env")).map((f) => f.replace(".env", "")) : []);
export function logsSince(node, sinceIso) {
  // both streams: the server logs to stdout, the entry point to stderr
  const r = spawnSync("docker", ["logs", "--since", sinceIso, container(node)], { encoding: "utf8", maxBuffer: 64 << 20 });
  return (r.stdout || "") + (r.stderr || "");
}
export function nodeState(node) {
  return JSON.parse(docker("inspect", "--format", "{{json .State}}", container(node)));
}

// ---------------------------------------------------------------------------
// raw HTTP, for uploads that must misbehave

/** Send an upload over a raw socket; `sent` bytes of a `declared`-byte body, then `then`. */
export function rawUpload(node, app, path, { declared, sent, readResponse = false, chunk = 1 << 20 }) {
  const u = new URL(node);
  return new Promise((resolve) => {
    const sock = net.connect(Number(u.port || 80), u.hostname);
    let response = "";
    sock.on("data", (d) => (response += d.toString()));
    sock.on("error", () => resolve({ response, error: true }));
    sock.on("close", () => resolve({ response }));
    sock.on("connect", async () => {
      sock.write(
        `PUT /admin/storage/upload?app_id=${app.appId} HTTP/1.1\r\nHost: ${u.host}\r\napp-id: ${app.appId}\r\n` +
          `authorization: Bearer ${app.token}\r\npath: ${path}\r\ncontent-type: application/octet-stream\r\n` +
          `content-length: ${declared}\r\nconnection: close\r\n\r\n`,
      );
      const buf = Buffer.alloc(chunk, 0x61);
      let left = sent;
      while (left > 0) {
        const n = Math.min(left, chunk);
        if (!sock.write(buf.subarray(0, n))) await new Promise((r) => sock.once("drain", r));
        left -= n;
      }
      if (!readResponse) sock.destroy();
    });
  });
}

// ---------------------------------------------------------------------------
// where blobs live, and which stores a scenario exercises

export const DEFAULT_PLACE = { disk: "disk", s3: "default", pg: "postgres" }[PROFILE];
export async function blobExists(place, app, loc) {
  if (place === "disk") return existsSync(`/blobs/${app.appId}/${loc}`);
  if (place === "postgres") return psql(`SELECT count(*) FROM rust_blobs WHERE app_id = '${app.appId}' AND location_id = '${loc}'`) === "1";
  return hasObject(place, app.appId, loc);
}
/** Every place that holds an object of `loc` for this app. */
export async function placesOf(app, loc) {
  const out = [];
  for (const p of ["disk", "postgres", "rfs", "rfs2", "mio", "default"]) if (await blobExists(p, app, loc)) out.push(p);
  return out;
}
/**
 * The stores a scenario runs against.
 *   patch: the named destination `rfs` (RustFS), plus the node default.
 *   main:  the node default only.
 * `s3Only` keeps just the stores that sit behind an S3 endpoint (and so behind
 * Toxiproxy): on main that exists only in the `s3` profile.
 */
export function targets({ s3Only = false } = {}) {
  const out = [];
  if (IS_PATCH) out.push({ label: "destination rfs", place: "rfs", proxy: "rustfs", marker: "destination/rfs", bind: (app) => assign(app, "rfs") });
  if (!s3Only || PROFILE === "s3") {
    const mk = { disk: "disk/", s3: "s3/default-bucket", pg: "postgres/" }[PROFILE];
    out.push({ label: `default (${PROFILE})`, place: DEFAULT_PLACE, proxy: PROFILE === "s3" ? "minio" : null, marker: mk, bind: () => {} });
  }
  return out;
}
/** Make a claimed sweep row look like its claimer died 10 minutes ago (the reclaim window is 5). */
export function ageClaims(app) {
  psql(
    `BEGIN;
     CREATE TEMP TABLE lab_aged ON COMMIT DROP AS
       SELECT app_id, location_id, created_at FROM app_files_to_sweep WHERE app_id = '${app.appId}';
     DELETE FROM app_files_to_sweep WHERE app_id = '${app.appId}';
     INSERT INTO app_files_to_sweep (app_id, location_id, created_at, process_id, updated_at)
       SELECT app_id, location_id, created_at, 'dead-node', now() - interval '10 minutes' FROM lab_aged;
     COMMIT;`,
  );
}
const filler = Buffer.alloc(1 << 20, 0x62);
export const bytes = (n) => (n <= filler.length ? filler.subarray(0, n) : Buffer.alloc(n, 0x62));
export const isoNow = () => new Date().toISOString();
