import { scenario, L } from "../lib/scenario.mjs";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
// Real use through the official admin SDK and instant-cli (vendored under
// LEGACY/client, built by bin/sdk), for an app on the default store and, with
// the patch, an app bound to a destination.
await scenario("F28", "real use: the admin SDK and instant-cli", async (t) => {
  const sdk = "/repo/LEGACY/client/packages/admin/dist/esm/index.js";
  if (!existsSync(sdk)) throw new Error("the admin SDK is not built (run bin/sdk)");
  const { init } = await import(sdk);
  for (const tg of L.targets()) {
    const app = t.app(tg.label);
    tg.bind(app);
    const db = init({ appId: app.appId, adminToken: app.token, apiURI: L.N1 });
    const up = await db.storage.uploadFile("photos/a.jpg", Buffer.from("first version"), { contentType: "image/jpeg" });
    t.expect(!!up?.data?.id, `${tg.label}: db.storage.uploadFile`);
    let files = (await db.query({ $files: {} })).$files;
    t.eq(files.length, 1, `${tg.label}: db.query({$files}) lists it`);
    t.eq(await (await fetch(files[0].url)).text(), "first version", `${tg.label}: fetch(url) returns the bytes`);
    t.eq((await L.placesOf(app, files[0]["location-id"])).join(","), tg.place, `${tg.label}: the object is in ${tg.place}`);
    await db.storage.uploadFile("photos/a.jpg", Buffer.from("second version"), { contentType: "image/jpeg" });
    files = (await db.query({ $files: {} })).$files;
    t.eq(files.length, 1, `${tg.label}: replacing keeps one row`);
    const res = await fetch(files[0].url);
    t.eq(await res.text(), "second version", `${tg.label}: and serves the new bytes`);
    t.eq(res.headers.get("content-type"), "image/jpeg", `${tg.label}: with the content-type`);
    await db.storage.uploadFile("photos/b.jpg", Buffer.from("other"), { contentType: "image/jpeg" });
    await db.storage.delete("photos/a.jpg");
    files = (await db.query({ $files: {} })).$files;
    t.eq(files.map((f) => f.path).join(","), "photos/b.jpg", `${tg.label}: db.storage.delete removes the row`);
    // the CLI against the same app (schema/perms push and pull)
    if (existsSync("/repo/LEGACY/client/packages/cli/dist/index.js")) {
      const r = spawnSync("node", ["/repo/scripts/cli-test.mjs", app.appId, app.token], { env: { ...process.env, API_URL: L.N1 }, encoding: "utf8", timeout: 300000 });
      const out = (r.stdout || "") + (r.stderr || "");
      t.expect(r.status === 0, `${tg.label}: the repository's instant-cli e2e passes against this app (${out.trim().split("\n").pop()?.slice(0, 100)})`);
      if (r.status !== 0) console.log(out.slice(-3000));
      const after = (await db.query({ $files: {} })).$files;
      t.eq(after.length, 1, `${tg.label}: the file survives the schema pushes`);
      t.eq((await fetch(after[0].url)).status, 200, `${tg.label}: and is still readable`);
    } else {
      t.note("instant-cli is not built: the CLI half did not run");
    }
  }
});
