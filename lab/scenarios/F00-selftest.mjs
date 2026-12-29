// The invariant checker must notice each kind of violation it claims to check.
import { scenario, L } from "../lib/scenario.mjs";
import { checkInvariants } from "../lib/invariants.mjs";
import { rmSync } from "node:fs";

await scenario("F00", "self-test: the invariant checker catches each violation", async (t) => {
  const app = t.app();
  const up = await L.upload(L.N1, app, "ok.txt", "fine");
  t.eq(up.status, 200, "upload");
  let inv = await checkInvariants([app], { settle: false });
  t.expect(!inv.i1.length && !inv.i2.length && !inv.i3.length, "all three hold after a plain upload");

  // I1: remove the blob behind the server's back
  if (L.DEFAULT_PLACE === "disk") L.docker("exec", L.container("node1"), "rm", `/blobs/${app.appId}/${up.loc}`);
  else if (L.DEFAULT_PLACE === "postgres") L.psql(`DELETE FROM rust_blobs WHERE app_id = '${app.appId}'`);
  else await L.s3("default", "DELETE", L.objectKey(app.appId, up.loc));
  inv = await checkInvariants([app], { settle: false });
  t.expect(inv.i1.length === 1, "I1 notices a $files row without its object");

  // I2: an object nobody knows about
  const stray = L.uuid();
  await L.s3("mio", "PUT", L.objectKey(app.appId, stray), { body: "stray" });
  inv = await checkInvariants([app], { settle: false });
  t.expect(inv.i2.some((v) => v.includes(stray)), "I2 notices an object without a row");
  // I3: the same object is also in a store its marker does not name
  t.expect(inv.i3.some((v) => v.includes(stray)), "I3 notices an object in the wrong store");
  await L.s3("mio", "DELETE", L.objectKey(app.appId, stray));

  // clean up so the scenario itself ends consistent
  await L.del(L.N1, app, "ok.txt");
});
