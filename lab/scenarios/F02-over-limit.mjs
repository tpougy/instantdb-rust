import { scenario, L } from "../lib/scenario.mjs";
await scenario("F02", "receiving: a file above the 100 MB limit", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    const up = await L.upload(L.N1, app, "big.bin", L.bytes(101 << 20), { "content-type": "application/octet-stream" });
    t.expect(up.status === 413 || up.status === 0, `${tg.label}: refused (status ${up.status} ${JSON.stringify(up.body).slice(0, 120)})`);
    if (up.status !== 413) t.note(`${tg.label}: the client saw ${JSON.stringify(up.body)} instead of a 413`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere");
});
