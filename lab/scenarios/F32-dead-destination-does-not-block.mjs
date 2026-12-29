import { scenario, L } from "../lib/scenario.mjs";
// A destination that is down, holding the OLDEST due rows, must not keep the
// default store and the other destinations from being swept in the same cycle.
await scenario("F32", "sweeper: a dead destination with the oldest rows does not hold back the others", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const nodes = ["node1", "node2", "node3"];
  for (const n of nodes) await t.reconfigure(n, { INSTANT_STORAGE_SWEEP_GRACE_HOURS: "768" });
  const dead = t.app("dead rfs");
  const other = t.app("live mio");
  const dflt = t.app("default");
  L.assign(dead, "rfs");
  L.assign(other, "mio");
  const made = {};
  for (const app of [dead, other, dflt]) {
    made[app.appId] = [];
    for (let i = 0; i < 3; i++) made[app.appId].push(await L.upload(L.N1, app, `f${i}.txt`, `file ${i}`));
    for (const u of made[app.appId]) await L.deleteEntity(L.N1, app, u.id);
    await L.sleep(50);
  }
  t.eq([dead, other, dflt].map((a) => L.queued(a)).join(","), "3,3,3", "three due rows per store; the dead destination's are the oldest");
  await L.proxyEnabled("rustfs", false);
  for (const n of nodes) await t.reconfigure(n, null); // grace 0: everything is due now
  await L.waitFor("the live destination and the default store to be swept", () => L.queued(other) === 0 && L.queued(dflt) === 0, 30000);
  t.expect(true, "the rows of the live destination and of the default store were swept");
  t.eq((await L.listObjects("mio", `${other.appId}/`)).length, 0, "the live destination's objects were deleted");
  if (L.PROFILE === "s3") t.eq((await L.listObjects("default", `${dflt.appId}/`)).length, 0, "the default bucket's objects were deleted");
  t.eq(L.queued(dead), 3, "the dead destination's rows are still queued");
  t.eq((await L.listObjects("rfs", `${dead.appId}/`)).length, 3, "and its objects are untouched");
  await L.proxyEnabled("rustfs", true);
  L.ageClaims(dead);
  await L.waitFor("the revived destination to be swept", async () => L.queued(dead) === 0 && (await L.listObjects("rfs", `${dead.appId}/`)).length === 0, 60000);
  t.expect(true, "once the destination is back (and the 5-minute claim is aged), its rows and objects go");
});
