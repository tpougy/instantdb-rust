import { scenario, L } from "../lib/scenario.mjs";
await scenario("F08", "writing to S3: the credential is wrong", async (t) => {
  if (!L.IS_PATCH && L.PROFILE !== "s3") t.na("no S3 store in this binary/profile");
  if (L.IS_PATCH) {
    const app = t.app("destination badkey");
    L.assign(app, "badkey");
    const up = await L.upload(L.N1, app, "x.txt", "never stored");
    t.eq(up.status, 500, "destination with a wrong secret: upload fails");
    t.note(`client message: ${JSON.stringify(up.body?.message ?? up.body).slice(0, 200)}`);
    t.eq((await L.listFiles(L.N2, app)).length, 0, "no $files row");
  }
  if (L.PROFILE === "s3") {
    const app = t.app("default credential wrong");
    await t.reconfigure("node1", { AWS_SECRET_ACCESS_KEY: "wrong-secret" });
    const up = await L.upload(L.N1, app, "x.txt", "never stored");
    t.eq(up.status, 500, "default store with a wrong secret: upload fails");
    t.eq((await L.listFiles(L.N2, app)).length, 0, "no $files row");
  }
  const inv = await t.invariants();
  t.eq(inv.objects, 0, "no object anywhere, in particular nothing fell back to the default store");
});
