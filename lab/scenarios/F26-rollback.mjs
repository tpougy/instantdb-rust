import { scenario, L } from "../lib/scenario.mjs";
// Rolls the nodes back to the main binary on the database the patch has been
// using, with files and due sweep rows in a named destination, then returns.
await scenario("F26", "rollback: the main binary runs on a database used by the patch, and back", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const nodes = ["node1", "node2", "node3"];
  const app = t.app();
  L.assign(app, "rfs");
  // long grace first, so the rows deleted below are still queued at rollback time
  for (const n of nodes) await t.reconfigure(n, { INSTANT_STORAGE_SWEEP_GRACE_HOURS: "768" });
  const ups = [];
  for (let i = 0; i < 4; i++) ups.push(await L.upload(L.N1, app, `f${i}.txt`, `file ${i}`));
  t.expect(ups.every((u) => u.status === 200), "four files in rfs");
  for (const u of ups.slice(0, 2)) await L.deleteEntity(L.N1, app, u.id);
  t.eq(L.queued(app), 2, "two of them deleted by transact: two sweep rows, held back by the grace");
  const url = L.serveUrl(L.N1, app.appId, ups[2].loc);

  const rolledBackAt = new Date().toISOString();
  for (const n of nodes) await t.reconfigure(n, { BIN: "main" }); // grace back to 0
  // the entry point prints the binary it starts on stderr; logsSince reads both streams
  t.expect(nodes.every((n) => /binary=main/.test(L.logsSince(n, rolledBackAt))), "the nodes now run the main binary");
  await L.sleep(15000);
  t.eq(L.psql(`SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${app.appId}' AND process_id IS NULL`), "2", "main: after 15 s its sweeper has not touched the destination's rows");
  let present = 0;
  for (const u of ups) if (await L.hasObject("rfs", app.appId, u.loc)) present++;
  t.eq(present, 4, "main: no object was deleted from rfs");
  t.eq(L.psql(`SELECT count(*) FROM rust_file_backends WHERE app_id = '${app.appId}' AND backend = 'destination'`), "4", "main: the destination markers are intact");
  const get = await L.download(url, { redirect: "manual" });
  t.eq(get.status, 404, "main: reading a file that lives in the destination answers 404 (it looks in its default store)");
  const during = await L.upload(L.N1, app, "during-rollback.txt", "written by main");
  t.eq(during.status, 200, "main: an upload of the bound app succeeds");
  t.eq((await L.placesOf(app, during.loc)).join(","), L.DEFAULT_PLACE, "main: it goes to the default store (main ignores rust_app_storage)");
  t.eq(L.psql(`SELECT destination FROM rust_app_storage WHERE app_id = '${app.appId}'`), "rfs", "main: the configuration row is untouched");

  for (const n of nodes) await t.reconfigure(n, null); // back to the patch
  const back = await L.download(url);
  t.eq(back.text, "file 2", "patch again: the file in the destination is readable");
  const row = await L.fileRow(L.N2, app, "during-rollback.txt");
  t.eq((await L.download(row.url)).text, "written by main", "patch again: the file main wrote is readable");
  await L.waitFor("the queue to drain", () => L.queued(app) === 0, 60000);
  present = 0;
  for (const u of ups) if (await L.hasObject("rfs", app.appId, u.loc)) present++;
  t.eq(present, 2, "patch again: the two deleted objects were removed from rfs");
  const again = await L.upload(L.N2, app, "after.txt", "after the round trip");
  t.eq((await L.placesOf(app, again.loc)).join(","), "rfs", "patch again: new uploads go to the destination");
});
