import { scenario, L } from "../lib/scenario.mjs";
await scenario("F30", "requirement 2: an unconfigured app on a node whose default is S3 with presigning", async (t) => {
  if (L.PROFILE !== "s3") t.na("only the s3 profile presigns $files.url");
  const app = t.app();
  const up = await L.upload(L.N1, app, "x.txt", "default bucket");
  t.eq(up.status, 200, "upload");
  const url3 = new URL((await L.fileRow(L.N3, app, "x.txt")).url);
  t.expect(url3.origin === "http://minio:9000" && url3.pathname.startsWith("/default-bucket/"), "node3 (no destinations): $files.url is the direct presigned url, as on main");
  const url1 = new URL((await L.fileRow(L.N1, app, "x.txt")).url);
  if (!L.IS_PATCH) {
    t.expect(url1.origin === "http://minio:9000", "main: node1 also hands out the direct presigned url");
  } else {
    t.expect(url1.pathname.startsWith("/storage/serve/"), "node1 (with destinations): $files.url goes through /storage/serve");
    const r = await L.download(url1.href, { redirect: "manual" });
    t.eq(r.status, 307, "which answers 307");
    t.expect((r.headers.get("location") ?? "").startsWith("http://minio:9000/default-bucket/"), "to the presigned url of the default bucket");
    t.note("documented change: with S3_DESTINATIONS set, a presigning S3 node serves every app's $files.url through /storage/serve");
  }
  t.eq((await L.download(url1.href)).text, "default bucket", "and the bytes come back");
});
