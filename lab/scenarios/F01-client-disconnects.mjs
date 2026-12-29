import { scenario, L } from "../lib/scenario.mjs";
await scenario("F01", "receiving: the client disconnects mid-upload", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    await L.rawUpload(L.N1, app, "cut.bin", { declared: 50 << 20, sent: 10 << 20 });
    await L.sleep(2000);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere");
});
