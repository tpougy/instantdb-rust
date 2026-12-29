import { scenario, L } from "../lib/scenario.mjs";
await scenario("F16", "deleting: the app is hard-deleted and the sweeper runs after the grace", async (t) => {
  const doomed = t.app("doomed");
  const keeper = t.app("keeper");
  const plan = L.IS_PATCH ? ["rfs", "rfs", "mio", "mio", null] : [null, null, null, null, null];
  const ups = [];
  for (const [i, dest] of plan.entries()) {
    if (L.IS_PATCH) for (const a of [doomed, keeper]) L.assign(a, dest);
    ups.push(await L.upload(i % 2 ? L.N1 : L.N2, doomed, `f${i}.txt`, `doomed ${i}`));
    await L.upload(L.N1, keeper, `f${i}.txt`, `keeper ${i}`);
  }
  if (L.IS_PATCH) L.assign(doomed, "rfs");
  t.expect(ups.every((u) => u.status === 200), "five uploads" + (L.IS_PATCH ? " (2 in rfs, 2 in mio, 1 in the default store)" : ""));
  L.psql(`UPDATE apps SET deletion_marked_at = now() WHERE id = '${doomed.appId}'`);
  await L.waitFor("the app to be purged", () => L.psql(`SELECT count(*) FROM apps WHERE id = '${doomed.appId}'`) === "0", 60000);
  await L.waitFor("the queue of the purged app to drain", () => L.queued(doomed) === 0, 60000);
  const inv = await t.invariants();
  const left = [];
  for (const u of ups) left.push(...(await L.placesOf(doomed, u.loc)));
  t.eq(left.join(","), "", "no object of the purged app is left in any store");
  if (L.IS_PATCH) t.eq(L.psql(`SELECT count(*) FROM rust_app_storage WHERE app_id = '${doomed.appId}'`), "0", "its rust_app_storage row is gone");
  t.eq(L.psql(`SELECT count(*) FROM rust_file_backends WHERE app_id = '${doomed.appId}' AND location_id NOT LIKE 'stream-%'`), "0", "its owner markers are gone");
  const files = await L.listFiles(L.N1, keeper);
  let ok = 0;
  for (const f of files) if ((await L.download(f.url)).status === 200) ok++;
  t.eq(ok, 5, "the other app's five files are intact and readable");
  void inv;
});
