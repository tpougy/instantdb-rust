import { scenario, L } from "../lib/scenario.mjs";
import { connect } from "../lib/ws.mjs";
await scenario("F19", "switching: a stream is open while the destination changes (finalize_blob)", async (t) => {
  const app = t.app();
  L.psql(`INSERT INTO rules (app_id, code) VALUES ('${app.appId}', '{"$streams": {"allow": {"create": "true", "view": "true"}}}'::jsonb)
          ON CONFLICT (app_id) DO UPDATE SET code = EXCLUDED.code`);
  const w = connect(L.N1, app.appId);
  await w.open;
  w.send({ op: "init", "app-id": app.appId });
  await w.waitFor((m) => m.op === "init-ok");
  w.send({ op: "start-stream", "client-id": "stream-" + L.uuid(), "reconnect-token": L.uuid() });
  const start = await w.waitFor((m) => m.op === "start-stream-ok");
  const streamId = start["stream-id"];
  w.send({ op: "append-stream", "stream-id": streamId, chunks: ["before the switch, "], offset: 0, done: false });
  await w.waitFor((m) => m.op === "stream-flushed" && m.offset === 19);
  if (L.IS_PATCH) L.assign(app, "rfs");
  else t.note("main: no destination to switch to; this run is the baseline for the stream itself");
  w.send({ op: "append-stream", "stream-id": streamId, chunks: ["after the switch"], offset: 19, done: true });
  await w.waitFor((m) => m.op === "stream-flushed" && m.done === true);
  await L.sleep(1500); // the finalize (spool -> S3 on an S3 default) runs after the flush
  const r = connect(L.N2, app.appId);
  await r.open;
  r.send({ op: "init", "app-id": app.appId });
  await r.waitFor((m) => m.op === "init-ok");
  r.send({ op: "subscribe-stream", "stream-id": streamId, offset: 0 });
  let content = "";
  await r.waitFor((m) => {
    if (m.op !== "stream-append") return false;
    content += m.content ?? "";
    return m.done === true || content.length >= 35;
  });
  t.eq(content, "before the switch, after the switch", "a reader on the other node gets every byte");
  const markers = L.rows(`SELECT location_id, backend, bucket FROM rust_file_backends WHERE app_id = '${app.appId}' AND location_id LIKE 'stream-%'`);
  t.eq(markers.length, 1, "one owner marker for the stream blob");
  const expected = { disk: "disk/", s3: "s3/default-bucket", pg: "postgres/" }[L.PROFILE];
  t.eq(`${markers[0]?.[1]}/${markers[0]?.[2] ?? ""}`, expected, "the stream's marker names the node default, not the app's destination");
  const strays = [...(await L.listObjects("rfs", `${app.appId}/`)), ...(await L.listObjects("mio", `${app.appId}/`))];
  t.eq(strays.length, 0, "no stream object in any named destination");
  if (L.PROFILE === "s3") {
    const inDefault = (await L.listObjects("default", `${app.appId}/`)).filter((k) => k.includes("stream-"));
    t.eq(inDefault.length, 1, "the finished stream was moved to the default bucket");
  }
  w.ws.close();
  r.ws.close();
});
