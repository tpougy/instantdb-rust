import { scenario, L } from "../lib/scenario.mjs";
await scenario("F15", "deleting: the S3 delete fails", async (t) => {
  const tgs = L.targets({ s3Only: true });
  if (!tgs.length) t.na("no S3 store in this binary/profile");
  for (const tg of tgs) {
    const app = t.app(tg.label);
    tg.bind(app);
    const up = await L.upload(L.N1, app, "x.txt", "delete me");
    t.eq(up.status, 200, `${tg.label}: upload`);
    await L.proxyEnabled(tg.proxy, false);
    const d = await L.del(L.N1, app, "x.txt");
    t.eq(d.status, 200, `${tg.label}: the delete request itself succeeds`);
    // wait until a sweeper has claimed the row and failed too
    await L.waitFor("a sweeper to claim the row", () => L.psql(`SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${app.appId}' AND process_id IS NOT NULL`) === "1", 20000);
    await L.sleep(1500);
    await L.proxyEnabled(tg.proxy, true);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: the $files row is gone`);
    t.expect(await L.blobExists(tg.place, app, up.loc), `${tg.label}: the object is still in the store`);
    t.eq(L.queued(app, up.loc), 1, `${tg.label}: and it is still in the sweep queue`);
    const mid = await t.invariants({ settle: false });
    t.expect(!mid.i2.length, `${tg.label}: I2 holds while the delete is pending`);
    if (L.SLOW) {
      t.note(`${tg.label}: waiting out the real 5-minute reclaim window`);
      await L.sleep(310_000);
    } else {
      L.ageClaims(app); // the claimer "died" 10 minutes ago
    }
    await L.waitFor("the sweeper to retry", async () => !(await L.blobExists(tg.place, app, up.loc)) && L.queued(app, up.loc) === 0, 60000);
    t.expect(true, `${tg.label}: after the reclaim window (${L.SLOW ? "real 5 minutes" : "simulated by ageing the claim"}) the object and the row are gone`);
  }
});
