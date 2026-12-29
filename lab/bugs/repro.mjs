// Direct reproductions of bugs of the unchanged main binary that the scenario
// matrix only shows indirectly. Run on main with the disk profile:
//   bin/up main disk && bin/runner node /lab/bugs/repro.mjs
// Each block prints what was expected and what was observed.
import * as L from "../lib/lab.mjs";

const say = (id, expected, observed) => console.log(`${id}\n  expected: ${expected}\n  observed: ${observed}\n`);
console.log(`binary=${L.BIN} profile=${L.PROFILE}\n`);

// B1 — a $files row deleted by a transaction on a disk/postgres node: the
// sweeper removes the queue row and the owner marker, never the blob.
{
  const app = L.createApp("B1");
  const up = await L.upload(L.N1, app, "b1.txt", "left behind");
  const tx = await L.deleteEntity(L.N1, app, up.id);
  await L.waitFor("the sweeper to drain the queue", () => L.queued(app) === 0, 30000);
  say(
    "B1  delete a $files entity with a transaction (not the storage route); sweep grace 0",
    "once the sweep row is gone, the blob is gone too",
    `transact ${tx.status}; sweep rows ${L.queued(app)}; owner marker "${L.marker(app, up.loc)}"; blob still in ${JSON.stringify(await L.placesOf(app, up.loc))}`,
  );
}

// B2 — the transaction of an upload fails after the blob was stored. No
// fault injection: an upload racing a delete of the same path is enough.
{
  const app = L.createApp("B2");
  let failed = null;
  let rounds = 0;
  while (!failed && rounds < 200) {
    const path = `race-${rounds++}.txt`;
    await L.upload(L.N1, app, path, "first");
    const [u] = await Promise.all([L.upload(L.N2, app, path, "second"), L.del(L.N1, app, path)]);
    if (u.status !== 200) failed = u;
  }
  await L.waitFor("the sweeper to drain the queue", () => L.queued(app) === 0, 30000);
  // blobs of this app that no $files row points at and no sweep row will ever remove
  const live = new Set((await L.listFiles(L.N1, app)).map((f) => f["location-id"]));
  const markers = L.rows(`SELECT location_id FROM rust_file_backends WHERE app_id = '${app.appId}'`).map((r) => r[0]);
  const orphans = markers.filter((loc) => !live.has(loc));
  say(
    "B2  an upload whose transaction fails after put_blob (an upload racing a delete of the same path)",
    "the failed upload leaves no blob behind, or queues it for the sweeper",
    failed
      ? `round ${rounds}: upload ${failed.status} ${failed.body?.type ?? ""} "${String(failed.body?.message ?? "").slice(0, 80)}"; owner markers without a $files row: ${orphans.length}; sweep rows ${L.queued(app)}`
      : `no upload failed in ${rounds} rounds (not reproduced in this run)`,
  );
}

// B6 — switching the global backend makes the earlier files unreadable.
if (L.PROFILE === "disk") {
  const app = L.createApp("B6");
  await L.upload(L.N1, app, "b6.txt", "written on disk");
  const row = await L.fileRow(L.N1, app, "b6.txt");
  const before = await L.download(row.url);
  const s3 = { STORAGE_BACKEND: "s3", S3_BUCKET: "default-bucket", S3_ENDPOINT: "http://minio:9000", AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "minioadmin", AWS_SECRET_ACCESS_KEY: "minioadmin", S3_PRESIGN: "0" };
  for (const n of ["node1", "node2", "node3"]) await L.reconfigure(n, s3);
  const after = await L.download(L.serveUrl(L.N1, app.appId, row["location-id"]));
  const del = await L.del(L.N1, app, "b6.txt");
  for (const n of ["node1", "node2", "node3"]) await L.reconfigure(n, null);
  say(
    "B6  STORAGE_BACKEND switched from disk to s3 with files already stored",
    "the file written on disk stays readable (its owner marker says disk), and a delete removes it from disk",
    `before the switch GET ${before.status}; after the switch GET ${after.status}; storage delete ${del.status}; blob still in ${JSON.stringify(await L.placesOf(app, row["location-id"]))}; sweep rows ${L.queued(app)}`,
  );
}
