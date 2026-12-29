import { scenario, L } from "../lib/scenario.mjs";
await scenario("F27", "identity: two destinations whose buckets have the same name", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const a = t.app("in rfs");
  const b = t.app("in mio");
  L.assign(a, "rfs");
  L.assign(b, "mio");
  const ua = [];
  const ub = [];
  for (let i = 0; i < 4; i++) {
    ua.push(await L.upload(L.N1, a, `f${i}.txt`, `a${i}`));
    ub.push(await L.upload(L.N2, b, `f${i}.txt`, `b${i}`));
  }
  t.expect([...ua, ...ub].every((u) => u.status === 200), "four files per app; both buckets are called `media`");
  // delete everything of A: two through the storage route, two by transact (sweeper)
  await L.del(L.N1, a, "f0.txt");
  await L.del(L.N2, a, "f1.txt");
  await L.deleteEntity(L.N1, a, ua[2].id);
  await L.deleteEntity(L.N2, a, ua[3].id);
  await L.waitFor("A's objects to go", async () => (await L.listObjects("rfs", `${a.appId}/`)).length === 0, 60000);
  await L.waitFor("the queue to drain", () => L.queued(a) === 0, 60000);
  t.eq((await L.listObjects("mio", `${b.appId}/`)).length, 4, "B's four objects are still in mio");
  let ok = 0;
  for (const f of await L.listFiles(L.N1, b)) if ((await L.download(f.url)).status === 200) ok++;
  t.eq(ok, 4, "and all readable");
});
