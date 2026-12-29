import { scenario, L } from "../lib/scenario.mjs";
await scenario("F20", "configuration: an invalid row", async (t) => {
  if (!L.IS_PATCH) t.na("needs rust_app_storage");
  const app = t.app();
  const before = await L.upload(L.N1, app, "before.txt", "written to the default store");
  t.eq(before.status, 200, "an upload before any configuration");
  for (const bad of ["Photos", "", "a-b", "http://169.254.169.254/", "x".repeat(33)]) {
    const r = L.tryPsql(`INSERT INTO rust_app_storage (app_id, destination) VALUES ('${L.uuid()}', '${bad}')`);
    t.expect(!r.ok && /check constraint/.test(r.out), `the database refuses destination ${JSON.stringify(bad)}`);
  }
  L.assign(app, "nope"); // well-formed, but no node has it
  for (const node of [L.N1, L.N2]) {
    const up = await L.upload(node, app, "after.txt", "must not be stored");
    t.eq(up.status, 500, `upload through ${node} fails`);
    t.eq(up.body?.message, L.NOT_CONFIGURED, "with the explicit message");
  }
  t.eq((await L.listFiles(L.N1, app)).length, 1, "no new $files row");
  t.eq(L.psql(`SELECT count(*) FROM rust_file_backends WHERE app_id = '${app.appId}'`), "1", "no marker was written for the refused uploads");
  const row = await L.fileRow(L.N2, app, "before.txt");
  t.eq((await L.download(row.url)).text, "written to the default store", "the file written earlier is still readable");
  L.assign(app, null);
  const after = await L.upload(L.N1, app, "after.txt", "back to normal");
  t.eq(after.status, 200, "removing the row brings uploads back");
  t.eq((await L.placesOf(app, after.loc)).join(","), L.DEFAULT_PLACE, "in the default store");
});
