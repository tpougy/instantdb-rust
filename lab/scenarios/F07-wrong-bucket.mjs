import { scenario, L } from "../lib/scenario.mjs";
await scenario("F07", "writing to S3: the bucket does not exist", async (t) => {
  if (!L.IS_PATCH && L.PROFILE !== "s3") t.na("no S3 store in this binary/profile");
  if (L.IS_PATCH) {
    const app = t.app("destination badbucket");
    L.assign(app, "badbucket");
    const up = await L.upload(L.N1, app, "x.txt", "never stored");
    t.eq(up.status, 500, "destination with a missing bucket: upload fails");
    t.note(`client message: ${JSON.stringify(up.body?.message ?? up.body).slice(0, 200)}`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, "no $files row");
  }
  if (L.PROFILE === "s3") {
    const app = t.app("default bucket missing");
    await t.reconfigure("node1", { S3_BUCKET: "does-not-exist" });
    const up = await L.upload(L.N1, app, "x.txt", "never stored");
    t.eq(up.status, 500, "default store with a missing bucket: upload fails");
    t.note(`default store client message: ${JSON.stringify(up.body?.message ?? up.body).slice(0, 200)}`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, "no $files row");
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere, in particular nothing fell back to the default store");
});
