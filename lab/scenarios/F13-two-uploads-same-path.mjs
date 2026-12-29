import { scenario, L } from "../lib/scenario.mjs";
await scenario("F13", "concurrency: two uploads to the same path", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    let bad = 0;
    for (let i = 0; i < 20; i++) {
      const path = `race-${i}.txt`;
      const [a, b] = await Promise.all([L.upload(i % 2 ? L.N1 : L.N2, app, path, `a${i}`), L.upload(i % 2 ? L.N2 : L.N1, app, path, `b${i}`)]);
      if (a.status !== 200 || b.status !== 200) bad++;
    }
    t.note(`${tg.label}: rounds where one of the two uploads did not return 200: ${bad}/20`);
    const files = await L.listFiles(L.N1, app);
    t.eq(files.length, 20, `${tg.label}: one $files row per path`);
    let unreadable = 0;
    for (const f of files) if ((await L.download(f.url)).status !== 200) unreadable++;
    t.eq(unreadable, 0, `${tg.label}: every surviving file is readable`);
  }
});
