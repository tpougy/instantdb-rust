import { scenario, L } from "../lib/scenario.mjs";
await scenario("F21", "configuration: a lost NOTIFY / a node without LISTEN", async (t) => {
  if (!L.IS_PATCH) t.na("needs rust_app_storage");
  const app = t.app();
  const check = async (label, dest, place) => {
    L.assign(app, dest);
    for (const [name, node] of [["node1", L.N1], ["node2", L.N2]]) {
      const up = await L.upload(node, app, `${label}-${name}.txt`, label);
      t.eq(up.status, 200, `${label}: upload through ${name}`);
      t.eq((await L.placesOf(app, up.loc)).join(","), place, `${label}: ${name} already follows the new row`);
    }
  };
  const killed = L.psql(`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'instant' AND query ILIKE 'listen%'`);
  t.note(`terminated ${killed} LISTEN backend(s) right before changing the row`);
  await check("listener killed", "rfs", "rfs");
  await t.reconfigure("node2", { INSTANT_BUS: "local" });
  await check("node2 on INSTANT_BUS=local", "mio", "mio");
  await check("back to the default", null, L.DEFAULT_PLACE);
});
