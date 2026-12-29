import { scenario, L } from "../lib/scenario.mjs";
// What a browser gets with a file: from the node (default store on disk or
// postgres) and from a destination that presigns, where the bytes come from
// the bucket after a redirect. The documentation says which headers are lost.
const pick = (h, names) => Object.fromEntries(names.map((n) => [n, h.get(n)]));
const NAMES = ["content-type", "content-security-policy", "x-content-type-options", "access-control-allow-origin"];
await scenario("F34", "reading: response headers of a default-store file and of a destination file", async (t) => {
  const html = "<script>document.title='x'</script>";
  const origin = { origin: "https://app.example.com" };
  const plain = t.app("default");
  await L.upload(L.N1, plain, "p.html", html, { "content-type": "text/html" });
  const r0 = await L.download((await L.fileRow(L.N1, plain, "p.html")).url, { headers: origin });
  t.note(`default store: ${r0.status} ${JSON.stringify(pick(r0.headers, NAMES))}`);
  if (L.PROFILE !== "s3") {
    t.eq(r0.headers.get("content-security-policy"), "sandbox; default-src 'none'", "served by the node: sandbox CSP");
    t.eq(r0.headers.get("access-control-allow-origin"), "*", "served by the node: any origin may read it");
  }
  if (!L.IS_PATCH) return;
  const app = t.app("rfs");
  L.assign(app, "rfs");
  await L.upload(L.N1, app, "p.html", html, { "content-type": "text/html" });
  const row = await L.fileRow(L.N1, app, "p.html");
  const hop = await L.download(row.url, { redirect: "manual", headers: origin });
  t.eq(hop.status, 307, "a file in a destination: the node answers 307");
  t.eq(hop.headers.get("access-control-allow-origin"), "*", "and the 307 itself can be followed from any origin");
  // after a cross-origin redirect of a cross-origin request a browser sends Origin: null
  const fin = await L.download(hop.headers.get("location"), { headers: { origin: "null" } });
  t.note(`destination, the store's answer to Origin: null: ${fin.status} ${JSON.stringify(pick(fin.headers, NAMES))}`);
  t.eq(fin.headers.get("content-type"), "text/html", "the store answers with the stored content-type");
  t.eq(fin.headers.get("content-security-policy"), null, "as documented: no sandbox CSP on what the store serves");
  t.eq(fin.headers.get("access-control-allow-origin"), null, "as documented: no CORS header unless the bucket has a CORS rule (this one has none)");
  const nl = L.tryPsql(`INSERT INTO rust_app_storage (app_id, destination) VALUES ('${L.uuid()}', E'rfs\\n')`);
  t.expect(!nl.ok, "the table's CHECK refuses a name with a trailing newline");
});
