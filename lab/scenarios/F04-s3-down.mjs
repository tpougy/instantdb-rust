import { scenario, L } from "../lib/scenario.mjs";
await scenario("F04", "writing to S3: the store is down", async (t) => {
  const tgs = L.targets({ s3Only: true });
  if (!tgs.length) t.na("no S3 store in this binary/profile");
  for (const tg of tgs) {
    const app = t.app(tg.label);
    tg.bind(app);
    await L.proxyEnabled(tg.proxy, false);
    const up = await L.upload(L.N1, app, "down.txt", "never stored");
    await L.proxyEnabled(tg.proxy, true);
    t.eq(up.status, 500, `${tg.label}: upload fails`);
    t.note(`${tg.label}: client message: ${JSON.stringify(up.body?.message ?? up.body).slice(0, 160)}`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
    const left = L.psql(`SELECT count(*) FROM rust_file_backends WHERE app_id = '${app.appId}'`);
    t.note(`${tg.label}: owner markers left behind by the failed upload: ${left}`);
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere (in particular not in the default store)");
});
