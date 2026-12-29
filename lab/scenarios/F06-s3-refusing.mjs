import { scenario, L } from "../lib/scenario.mjs";
await scenario("F06", "writing to S3: the store resets connections", async (t) => {
  const tgs = L.targets({ s3Only: true });
  if (!tgs.length) t.na("no S3 store in this binary/profile");
  for (const tg of tgs) {
    const app = t.app(tg.label);
    tg.bind(app);
    await L.toxic(tg.proxy, { type: "reset_peer", stream: "upstream", attributes: { timeout: 0 } });
    const up = await L.upload(L.N1, app, "reset.txt", "never stored");
    await L.resetToxics();
    t.eq(up.status, 500, `${tg.label}: upload fails`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere");
});
