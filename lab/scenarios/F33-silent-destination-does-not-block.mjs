import { scenario, L } from "../lib/scenario.mjs";
// A destination that ACCEPTS the connection and never answers (F32's refuses
// it, which fails in milliseconds). The sweeper gives a delete up after 30 s,
// and the rest of that destination's batch with it. A pass waits for every
// store, so rows of the other stores that become due while it waits are
// swept when the pass ends: about 30 s later, where the client's own limit
// would make it 300 s for every 16 rows. One node, so nothing else can sweep
// in its place.
await scenario("F33", "sweeper: a destination that accepts and never answers does not delay the others", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const N = 40; // three rounds of 16 deletes, were each round to wait on its own
  L.docker("stop", L.container("node2"));
  L.docker("stop", L.container("node3"));
  await t.reconfigure("node1", { S3_DEST_MIO_ENDPOINT: "http://blackhole:9000" });
  const hung = t.app("silent mio");
  const other = t.app("live rfs");
  const dflt = t.app("default");
  L.assign(other, "rfs"); // scopes go by name: mio's comes before rfs's
  const ou = await L.upload(L.N1, other, "o.txt", "x");
  const du = await L.upload(L.N1, dflt, "d.txt", "x");
  t.expect(ou.status === 200 && du.status === 200, "uploads (one in rfs, one in the default store)");
  // N due rows of the silent destination, marker first like an upload
  L.psql(`CREATE TEMP TABLE x AS SELECT '${hung.appId}'::uuid AS app_id, gen_random_uuid()::text AS location_id FROM generate_series(1, ${N});
          INSERT INTO rust_file_backends (app_id, location_id, backend, bucket) SELECT app_id, location_id, 'destination', 'mio' FROM x;
          INSERT INTO app_files_to_sweep (app_id, location_id, created_at) SELECT app_id, location_id, now() - interval '1 hour' FROM x;`);
  const claimed = () => Number(L.psql(`SELECT count(*) FROM app_files_to_sweep WHERE app_id = '${hung.appId}' AND process_id IS NOT NULL`));
  await L.waitFor("the sweeper to claim the silent destination's rows", () => claimed() === N, 20000, 200);
  const t0 = Date.now();
  await L.del(L.N1, other, "o.txt");
  await L.del(L.N1, dflt, "d.txt");
  const done = {};
  while (Date.now() - t0 < 120000 && !(done.rfs && done.default)) {
    if (!done.rfs && L.queued(other) === 0) done.rfs = (Date.now() - t0) / 1000;
    if (!done.default && L.queued(dflt) === 0) done.default = (Date.now() - t0) / 1000;
    await L.sleep(500);
  }
  t.note(`${N} due rows in the silent destination; rows queued after its pass began: default store swept after ${done.default ?? "> 120"} s, next destination (rfs) after ${done.rfs ?? "> 120"} s`);
  t.expect((done.default ?? Infinity) < 45, "the default store is swept once the pass ends (one 30 s wait), not after the client's 300 s per 16 rows");
  t.expect((done.rfs ?? Infinity) < 45, "and so is the next destination");
  t.eq(L.queued(hung), N, "the silent destination's rows are still queued");
  const log = L.logsSince("node1", new Date(t0 - 30000).toISOString());
  t.expect(/storage sweep failed for one store.*destination\/mio/.test(log), "the node's log names the silent destination");
  L.psql(`DELETE FROM app_files_to_sweep WHERE app_id = '${hung.appId}'; DELETE FROM rust_file_backends WHERE app_id = '${hung.appId}'`);
});
