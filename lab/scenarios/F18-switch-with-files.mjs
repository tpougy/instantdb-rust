import { scenario, L } from "../lib/scenario.mjs";
await scenario("F18", "switching: default -> A -> B -> A -> default with files at every step", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const app = t.app();
  const steps = [null, "rfs", "mio", "rfs", null];
  const ups = [];
  for (const [i, dest] of steps.entries()) {
    L.assign(app, dest);
    ups.push(await L.upload(i % 2 ? L.N2 : L.N1, app, `step-${i}.txt`, `content of step ${i}`));
  }
  t.expect(ups.every((u) => u.status === 200), "an upload at each of the five steps");
  const where = [];
  for (const u of ups) where.push((await L.placesOf(app, u.loc)).join("+"));
  t.eq(where.join(","), [L.DEFAULT_PLACE, "rfs", "mio", "rfs", L.DEFAULT_PLACE].join(","), "each file is where the configuration of its moment said");
  for (const node of [L.N1, L.N2]) {
    const files = await L.listFiles(node, app);
    let ok = 0;
    for (const f of files) {
      const i = Number(f.path.match(/step-(\d)/)[1]);
      const d = await L.download(L.via(node, f.url));
      if (d.status === 200 && d.text === `content of step ${i}`) ok++;
    }
    t.eq(ok, 5, `all five readable through ${node}`);
  }
  // the app is back on the default store: replacing the step-1 file must delete its object in rfs
  const rep = await L.upload(L.N1, app, "step-1.txt", "replaced");
  t.eq(rep.status, 200, "replace the file written to rfs, now that the app is back on the default store");
  t.eq((await L.placesOf(app, rep.loc)).join(","), L.DEFAULT_PLACE, "the replacement is in the default store");
  await L.waitFor("the replaced object to leave rfs", async () => !(await L.hasObject("rfs", app.appId, ups[1].loc)), 20000);
  t.expect(true, "the replaced object left rfs");
  const d = await L.del(L.N2, app, "step-2.txt");
  t.eq(d.status, 200, "delete the file written to mio");
  await L.waitFor("the deleted object to leave mio", async () => !(await L.hasObject("mio", app.appId, ups[2].loc)), 20000);
  t.expect(true, "the deleted object left mio");
});
