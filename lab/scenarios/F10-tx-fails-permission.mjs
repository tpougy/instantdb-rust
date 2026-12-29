import { scenario, L } from "../lib/scenario.mjs";
import { failTransactsOf, stopFailing } from "../lib/failtx.mjs";
// Known on main (the blob is written before the transaction and nothing
// removes it when the transaction fails): I2 is expected to be violated.
await scenario("F10", "between S3 and database: the transaction fails (insufficient_privilege)", async (t) => {
  try {
    for (const tg of L.targets()) {
      const app = t.app(tg.label);
      tg.bind(app);
      failTransactsOf(app, "42501");
      const up = await L.upload(L.N1, app, "x.txt", "blob without a row");
      t.expect(up.status >= 400, `${tg.label}: upload fails (status ${up.status}, ${JSON.stringify(up.body?.message ?? up.body).slice(0, 120)})`);
      t.eq((await L.listFiles(L.N2, app)).length, 0, `${tg.label}: no $files row`);
      const markers = L.rows(`SELECT location_id FROM rust_file_backends WHERE app_id = '${app.appId}'`);
      for (const [loc] of markers) t.note(`${tg.label}: orphan object in [${(await L.placesOf(app, loc)).join(",")}], marker ${L.marker(app, loc)}, sweep rows ${L.queued(app, loc)}`);
    }
  } finally {
    stopFailing();
  }
});
