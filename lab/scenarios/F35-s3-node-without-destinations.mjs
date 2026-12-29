import { scenario, L } from "../lib/scenario.mjs";
// Mixed fleet on a presigning S3 default: node3 sets no S3_DESTINATIONS, so
// it presigns $files.url against the default bucket without looking at where
// the file is. The documentation states this case: the store answers 404
// (a node whose default is disk or postgres answers 500 instead, F23).
await scenario("F35", "mixed fleet: a presigning S3 node without destinations reads a destination's file", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  if (L.PROFILE !== "s3") t.na("needs the s3 profile");
  const app = t.app();
  L.assign(app, "rfs");
  const up = await L.upload(L.N1, app, "a.txt", "in rfs");
  t.eq(up.status, 200, "upload through node1 lands in rfs");
  const viaN1 = await L.fileRow(L.N1, app, "a.txt");
  t.eq((await L.download(viaN1.url)).text, "in rfs", "node1's $files.url downloads it");
  const viaN3 = new URL((await L.fileRow(L.N3, app, "a.txt")).url);
  t.expect(viaN3.origin === "http://minio:9000" && viaN3.pathname.startsWith("/default-bucket/"), "as documented: node3's $files.url is a presigned url of the default bucket");
  const r = await L.download(viaN3.href);
  t.note(`GET node3's url -> ${r.status} ${r.text.slice(0, 80).replace(/\s+/g, " ")}`);
  t.eq(r.status, 404, "as documented: the store answers 404 (not found there), not 500");
  t.eq(await L.hasObject("default", app.appId, up.loc), false, "and nothing was written to the default bucket");
  const up3 = await L.upload(L.N3, app, "b.txt", "never stored");
  t.eq(`${up3.status}:${up3.body?.message}`, `500:${L.NOT_CONFIGURED}`, "writing through node3 still fails loudly");
});
