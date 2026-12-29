import { scenario, L } from "../lib/scenario.mjs";
// node1 has a 1 GB memory limit; the point is to record what four 90 MB
// uploads at once do to it, and that whatever happens leaves no inconsistency.
const peakMem = async (run) => {
  let peak = 0;
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      try {
        const cur = Number(L.docker("exec", L.container("node1"), "cat", "/sys/fs/cgroup/memory.peak"));
        if (cur > peak) peak = cur;
      } catch {}
      await L.sleep(500);
    }
  })();
  const out = await run();
  stop = true;
  await sampler;
  return [out, peak];
};
await scenario("F03", "receiving: four 90 MB uploads at once on a 1 GB node", async (t) => {
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    L.docker("restart", "-t", "2", L.container("node1"));
    await L.healthy("node1");
    const body = L.bytes(90 << 20);
    const [res, peak] = await peakMem(() =>
      Promise.all([0, 1, 2, 3].map((i) => L.upload(L.N1, app, `big-${i}.bin`, body, { "content-type": "application/octet-stream" }))),
    );
    const st = L.nodeState("node1");
    const statuses = res.map((r) => r.status).join(",");
    t.note(`${tg.label}: statuses ${statuses}; node1 OOMKilled=${st.OOMKilled} running=${st.Running}; peak memory ${(peak / 2 ** 20).toFixed(0)} MiB`);
    if (!st.Running) {
      L.docker("start", L.container("node1"));
      await L.healthy("node1");
    }
    const files = await L.listFiles(L.N2, app);
    t.eq(files.length, res.filter((r) => r.status === 200).length, `${tg.label}: one $files row per successful upload`);
    // free the space again
    for (const f of files) await L.del(L.N2, app, f.path);
  }
});
