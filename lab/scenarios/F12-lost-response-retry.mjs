import { scenario, L } from "../lib/scenario.mjs";
await scenario("F12", "after the commit: the response is lost and the client retries", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    const n = 64 << 10;
    await L.rawUpload(L.N1, app, "retry.bin", { declared: n, sent: n });
    await L.sleep(2000);
    const first = await L.listFiles(L.N2, app);
    t.note(`${tg.label}: after the client hung up without reading, the first attempt ${first.length ? "was committed" : "left no $files row"}`);
    const up = await L.upload(L.N1, app, "retry.bin", L.bytes(n), { "content-type": "application/octet-stream" });
    t.eq(up.status, 200, `${tg.label}: the retry succeeds`);
    const files = await L.listFiles(L.N2, app);
    t.eq(files.length, 1, `${tg.label}: exactly one $files row for the path`);
    t.expect(await L.blobExists(tg.place, app, up.loc), `${tg.label}: the retried object is in ${tg.place}`);
  }
});
