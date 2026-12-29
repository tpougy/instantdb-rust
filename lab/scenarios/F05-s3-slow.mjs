import { scenario, L } from "../lib/scenario.mjs";
await scenario("F05", "writing to S3: the store is slow", async (t) => {
  const tgs = L.targets({ s3Only: true });
  if (!tgs.length) t.na("no S3 store in this binary/profile");
  for (const tg of tgs) {
    const app = t.app(tg.label);
    tg.bind(app);
    await L.toxic(tg.proxy, { type: "latency", stream: "downstream", attributes: { latency: 3000 } });
    let t0 = Date.now();
    const a = await L.upload(L.N1, app, "latency.txt", "slow answer");
    t.note(`${tg.label}: 3 s latency -> status ${a.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await L.resetToxics();
    await L.toxic(tg.proxy, { type: "bandwidth", stream: "upstream", attributes: { rate: 256 } });
    t0 = Date.now();
    const b = await L.upload(L.N1, app, "bandwidth.bin", L.bytes(5 << 20), { "content-type": "application/octet-stream" });
    t.note(`${tg.label}: 256 kB/s for 5 MB -> status ${b.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await L.resetToxics();
    const ok = [a, b].filter((r) => r.status === 200).length;
    t.eq((await L.listFiles(L.N2, app)).length, ok, `${tg.label}: one $files row per successful upload`);
    for (const r of [a, b]) if (r.status === 200) t.expect(await L.blobExists(tg.place, app, r.loc), `${tg.label}: the object of a successful upload is in ${tg.place}`);
  }
});
