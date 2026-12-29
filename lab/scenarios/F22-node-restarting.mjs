import { scenario, L } from "../lib/scenario.mjs";
await scenario("F22", "configuration: a node restarts under upload traffic", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    let retries = 0;
    let restart;
    for (let i = 0; i < 30; i++) {
      if (i === 8) restart = (async () => L.docker("restart", "-t", "3", L.container("node1")))();
      const node = i % 2 ? L.N2 : L.N1;
      for (let attempt = 0; ; attempt++) {
        const up = await L.upload(attempt % 2 ? (node === L.N1 ? L.N2 : L.N1) : node, app, `f${i}.txt`, `file ${i}`);
        if (up.status === 200) break;
        retries++;
        if (attempt > 40) throw new Error(`upload ${i} never succeeded: ${JSON.stringify(up)}`);
        await L.sleep(250);
      }
    }
    await restart;
    await L.healthy("node1");
    t.note(`${tg.label}: ${retries} client retries`);
    const files = await L.listFiles(L.N1, app);
    t.eq(files.length, 30, `${tg.label}: all thirty paths exist exactly once`);
    let ok = 0;
    for (const f of files) if ((await L.download(f.url)).status === 200) ok++;
    t.eq(ok, 30, `${tg.label}: all readable`);
  }
});
