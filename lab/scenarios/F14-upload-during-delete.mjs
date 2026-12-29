import { scenario, L } from "../lib/scenario.mjs";
await scenario("F14", "concurrency: an upload racing a delete of the same path", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    const seen = {};
    for (let i = 0; i < 20; i++) {
      const path = `race-${i}.txt`;
      await L.upload(L.N1, app, path, `first ${i}`);
      const [u, d] = await Promise.all([L.upload(i % 2 ? L.N1 : L.N2, app, path, `second ${i}`), L.del(i % 2 ? L.N2 : L.N1, app, path)]);
      const k = `upload ${u.status}${u.status === 200 ? "" : " " + (u.body?.type ?? "")} / delete ${d.status}`;
      seen[k] = (seen[k] ?? 0) + 1;
    }
    t.note(`${tg.label}: outcomes ${JSON.stringify(seen)}`);
    const files = await L.listFiles(L.N1, app);
    t.note(`${tg.label}: ${files.length}/20 paths survived the race`);
    let unreadable = 0;
    for (const f of files) if ((await L.download(f.url)).status !== 200) unreadable++;
    t.eq(unreadable, 0, `${tg.label}: every surviving file is readable`);
  }
});
