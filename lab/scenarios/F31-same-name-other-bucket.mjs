import { scenario, L } from "../lib/scenario.mjs";
// Operator error the specification declares unsupported: the same destination
// name is pointed at another bucket while it holds files. The scenario records
// what happens; the object left behind (I2) is expected.
await scenario("F31", "operation: the same destination name is pointed at another bucket", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const app = t.app();
  L.assign(app, "rfs");
  const kept = await L.upload(L.N1, app, "kept.txt", "in media");
  const gone = await L.upload(L.N1, app, "gone.txt", "in media too");
  const other = { S3_DEST_RFS_BUCKET: "media2" };
  await t.reconfigure("node1", other);
  await t.reconfigure("node2", other);
  const get = await L.download(L.serveUrl(L.N1, app.appId, kept.loc));
  t.eq(get.status, 404, "the old file now answers 404 from the store (the redirect points at the other bucket)");
  await L.deleteEntity(L.N1, app, gone.id);
  await L.sleep(8000);
  const rowLeft = L.queued(app, gone.loc);
  const objLeft = await L.hasObject("rfs", app.appId, gone.loc);
  t.note(`after deleting a file: sweep row ${rowLeft ? "still queued" : "REMOVED"}, object in the original bucket ${objLeft ? "STILL THERE" : "gone"} (the store answers the DELETE of a missing key with success)`);
  t.eq((await L.listObjects("default", `${app.appId}/`)).length, 0, "nothing was written to the default bucket");
  t.eq((await L.listObjects("rfs2", `${app.appId}/`)).length, 0, "nothing of the old files appeared in the other bucket");
  const up = await L.upload(L.N1, app, "new.txt", "in media2");
  t.eq((await L.placesOf(app, up.loc)).join(","), "rfs2", "new uploads go to the bucket the name now points at");
});
