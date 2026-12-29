import { scenario, L } from "../lib/scenario.mjs";
// Known on main, same cause as F09: I2 is expected to be violated.
await scenario("F11", "between S3 and database: the process dies before the commit", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    // node1 reaches Postgres through the proxy: every round trip now takes 1.5 s
    await L.toxic("pg", { type: "latency", stream: "downstream", attributes: { latency: 1500 } });
    const pending = L.upload(L.N1, app, "x.txt", "blob without a row");
    let loc;
    await L.waitFor("the blob to be written", async () => {
      const r = L.rows(`SELECT location_id FROM rust_file_backends WHERE app_id = '${app.appId}'`);
      if (!r.length) return false;
      loc = r[0][0];
      return L.blobExists(tg.place, app, loc);
    }, 90000, 100);
    L.docker("kill", L.container("node1"));
    const up = await pending;
    await L.resetToxics();
    L.docker("start", L.container("node1"));
    await L.healthy("node1");
    t.expect(up.status !== 200, `${tg.label}: the client did not get a success (status ${up.status})`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
    t.note(`${tg.label}: orphan object in [${(await L.placesOf(app, loc)).join(",")}], marker ${L.marker(app, loc)}, sweep rows ${L.queued(app, loc)}`);
  }
});
