import { scenario, L } from "../lib/scenario.mjs";
await scenario("F29", "reading: the shape of a download (redirect, Range, HEAD, old URL)", async (t) => {
  const body = "0123456789abcdefghijklmnopqrstuvwxyz";
  if (!L.IS_PATCH) {
    // baseline of what main answers to HEAD and Range
    const app = t.app();
    const up = await L.upload(L.N1, app, "x.txt", body);
    const row = await L.fileRow(L.N1, app, "x.txt");
    const head = await L.download(row.url, { method: "HEAD" });
    const range = await L.download(row.url, { headers: { range: "bytes=0-9" } });
    t.note(`main: $files.url is ${new URL(row.url).pathname.startsWith("/storage/serve") ? "/storage/serve" : "a presigned S3 url"}; HEAD -> ${head.status}; Range -> ${range.status} with ${range.buf.length} bytes`);
    t.eq((await L.download(row.url)).text, body, "GET returns the bytes");
    void up;
    return;
  }
  const app = t.app();
  L.assign(app, "rfs");
  const up = await L.upload(L.N1, app, "x.txt", body, { "content-type": "text/plain" });
  const row = await L.fileRow(L.N2, app, "x.txt");
  t.expect(new URL(row.url).pathname.startsWith("/storage/serve/"), "$files.url is a /storage/serve url");
  const manual = await L.download(row.url, { redirect: "manual" });
  t.eq(manual.status, 307, "GET answers 307");
  const loc = manual.headers.get("location") ?? "";
  t.expect(loc.startsWith(`http://rustfs:9000/media/${app.appId}/`), `Location points at the destination's public endpoint and bucket (${loc.slice(0, 70)}…)`);
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  t.eq(new URL(loc).searchParams.get("X-Amz-Date"), `${today}T000000Z`, "the redirect is signed for the url's own day");
  const followed = await L.download(row.url);
  t.eq(followed.text, body, "following the redirect returns the bytes");
  t.eq(followed.headers.get("content-type"), "text/plain", "with the stored content-type");
  const range = await L.download(row.url, { headers: { range: "bytes=0-9" } });
  t.eq(`${range.status}:${range.text}`, "206:0123456789", "Range is honoured by the destination (206, ten bytes)");
  const head = await L.download(row.url, { method: "HEAD", redirect: "manual" });
  const headFollowed = await L.download(row.url, { method: "HEAD" });
  t.note(`HEAD /storage/serve -> ${head.status}; following it -> ${headFollowed.status} from the store (content-length ${headFollowed.headers.get("content-length")})`);
  t.eq(headFollowed.status, 200, "HEAD works end to end");
  // a url signed three days ago
  const day = Math.floor(Date.now() / 86_400_000) - 3;
  const old = await L.download(L.serveUrl(L.N1, app.appId, up.loc, day), { redirect: "manual" });
  const oldDate = new Date(day * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
  t.eq(old.status, 307, "a url signed three days ago still redirects");
  t.eq(new URL(old.headers.get("location")).searchParams.get("X-Amz-Date"), `${oldDate}T000000Z`, "and the redirect carries that day, not today (no lifetime extension)");
  t.eq((await L.download(L.serveUrl(L.N1, app.appId, up.loc, day))).text, body, "and it still downloads");
  const expired = await L.download(L.serveUrl(L.N1, app.appId, up.loc, day - 5), { redirect: "manual" });
  t.eq(expired.status, 403, "a url signed eight days ago is refused by the server");
  // a destination with PRESIGN=0 is proxied
  L.assign(app, "mio");
  const up2 = await L.upload(L.N1, app, "y.txt", body);
  const direct = await L.download(L.serveUrl(L.N2, app.appId, up2.loc), { redirect: "manual" });
  t.eq(`${direct.status}:${direct.text}`, `200:${body}`, "a destination with PRESIGN=0 is served through the node, without redirect");
  const headProxy = await L.download(L.serveUrl(L.N2, app.appId, up2.loc), { method: "HEAD" });
  t.eq(headProxy.status, 200, "HEAD on the proxied destination answers 200");
});
