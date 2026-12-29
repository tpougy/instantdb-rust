import { scenario, L } from "../lib/scenario.mjs";
await scenario("F17", "switching: the destination changes while an upload is in flight", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const app = t.app();
  L.assign(app, "rfs");
  await L.toxic("rustfs", { type: "bandwidth", stream: "upstream", attributes: { rate: 128 } });
  const pending = L.upload(L.N1, app, "inflight.bin", L.bytes(1 << 20), { "content-type": "application/octet-stream" });
  await L.waitFor("the in-flight upload to record its marker", () => L.psql(`SELECT count(*) FROM rust_file_backends WHERE app_id = '${app.appId}'`) === "1", 20000, 100);
  L.assign(app, "mio");
  const second = await L.upload(L.N2, app, "after.txt", "after the switch");
  const first = await pending;
  await L.resetToxics();
  t.eq(first.status, 200, "the in-flight upload finishes");
  t.eq(L.marker(app, first.loc), "destination/rfs", "its marker names the destination it started with");
  t.eq((await L.placesOf(app, first.loc)).join(","), "rfs", "and its object is there, and only there");
  t.eq(second.status, 200, "the upload after the switch succeeds");
  t.eq((await L.placesOf(app, second.loc)).join(","), "mio", "and lands in the new destination");
});
