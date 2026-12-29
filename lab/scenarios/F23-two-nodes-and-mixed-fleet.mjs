import { scenario, L } from "../lib/scenario.mjs";
await scenario("F23", "configuration: two nodes on one database, and a node without the destination", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    const up = await L.upload(L.N1, app, "x.txt", "written by node1");
    t.eq(up.status, 200, `${tg.label}: upload through node1`);
    const row = await L.fileRow(L.N2, app, "x.txt");
    t.eq((await L.download(L.via(L.N2, row.url))).text, "written by node1", `${tg.label}: node2 serves it`);
    t.eq((await L.del(L.N2, app, "x.txt")).status, 200, `${tg.label}: node2 deletes it`);
    await L.waitFor("the object to go", async () => !(await L.blobExists(tg.place, app, up.loc)), 20000);
    t.expect(true, `${tg.label}: the object is gone from ${tg.place}`);
  }
  if (!L.IS_PATCH) return t.note("main: the mixed-fleet half needs named destinations");
  // node3 has the same default store but no named destinations
  const app = t.app("mixed fleet");
  L.assign(app, "rfs");
  const kept = await L.upload(L.N1, app, "kept.txt", "in rfs");
  const swept = await L.upload(L.N1, app, "swept.txt", "in rfs, to be swept");
  const up3 = await L.upload(L.N3, app, "via-node3.txt", "must not be stored");
  t.eq(up3.status, 500, "an upload of the configured app through node3 fails");
  t.eq(up3.body?.message, L.NOT_CONFIGURED, "with the explicit message");
  const get3 = await L.download(L.serveUrl(L.N3, app.appId, kept.loc), { redirect: "manual" });
  t.eq(get3.status, 500, "node3 answers 500, not 404, for a file in a destination it lacks");
  // only node3 running: a due sweep row of the destination must stay unclaimed
  L.docker("stop", "-t", "3", L.container("node1"), L.container("node2"));
  const de = await L.deleteEntity(L.N3, app, swept.id);
  t.eq(de.status, 200, "delete the $files entity through node3 (no synchronous blob delete)");
  await L.sleep(10000);
  t.eq(L.psql(`SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${app.appId}' AND location_id = '${swept.loc}' AND process_id IS NULL`), "1", "after 10 s alone, node3 has not claimed the destination's row");
  t.expect(await L.hasObject("rfs", app.appId, swept.loc), "and the object is still in rfs");
  L.docker("start", L.container("node1"), L.container("node2"));
  await L.healthy("node1");
  await L.healthy("node2");
  await L.waitFor("a node with the destination to sweep it", async () => !(await L.hasObject("rfs", app.appId, swept.loc)) && L.queued(app, swept.loc) === 0, 60000);
  t.expect(true, "once node1/node2 are back, the object and the row go");
});
