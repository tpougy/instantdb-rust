// The three invariants every scenario checks, over the apps it created.
//
// Where a blob should be = its marker in rust_file_backends:
//   destination/<name> -> that destination's bucket   s3/<bucket> -> the default bucket
//   disk -> /blobs/<app>/<loc>   postgres -> rust_blobs   no marker -> the profile's default
//
// I1  every $files row has its object, where the marker says
// I2  every object has a $files row or a row in the sweep queue
// I3  no object sits in a store other than the one its marker names
//
// Stream blobs (`stream-*`) are not $files and are left out.
import { existsSync, readdirSync } from "node:fs";
import { PROFILE, STORES, filesLocationAttr, listObjects, objectKey, psql, rows, sleep } from "./lab.mjs";

const DEFAULT_PLACE = { disk: "disk", s3: "default", pg: "postgres" }[PROFILE];
const DEST_STORE = { rfs: "rfs", mio: "mio" };
const BUCKET_STORES = ["rfs", "rfs2", "mio", "default"];

function placeOf(markerRow) {
  if (!markerRow) return DEFAULT_PLACE;
  const [backend, bucket] = markerRow;
  if (backend === "destination") return DEST_STORE[bucket] ?? `destination:${bucket}`;
  if (backend === "s3") return bucket === STORES.default.bucket ? "default" : `s3:${bucket}`;
  return backend; // disk | postgres
}

async function queueSettled() {
  let prev = null;
  let same = 0;
  for (let i = 0; i < 30 && same < 2; i++) {
    const n = psql("SELECT count(*) || ':' || coalesce(max(updated_at)::text, '') FROM app_files_to_sweep");
    same = n === prev ? same + 1 : 0;
    prev = n;
    await sleep(2000);
  }
}

export async function checkInvariants(apps, { settle = true } = {}) {
  if (settle) await queueSettled();
  const out = { i1: [], i2: [], i3: [], objects: 0, files: 0 };
  const attr = filesLocationAttr();
  for (const app of apps) {
    const id = app.appId;
    const tag = app.title ?? id.slice(0, 8);
    const files = new Set(
      rows(`SELECT value #>> '{}' FROM triples WHERE app_id = '${id}' AND attr_id = '${attr}'`).map((r) => r[0]),
    );
    const queue = new Set(rows(`SELECT location_id FROM app_files_to_sweep WHERE app_id = '${id}'`).map((r) => r[0]));
    const markers = new Map(
      rows(`SELECT location_id, backend, bucket FROM rust_file_backends WHERE app_id = '${id}'`).map((r) => [r[0], [r[1], r[2] ?? ""]]),
    );
    // every place a blob of this app can be
    const found = new Map(); // place -> Set(loc)
    for (const store of BUCKET_STORES) {
      const keys = await listObjects(store, `${id}/`);
      found.set(store, new Set(keys.map((k) => k.split("/").pop())));
    }
    const dir = `/blobs/${id}`;
    found.set("disk", new Set(existsSync(dir) ? readdirSync(dir) : []));
    found.set("postgres", new Set(rows(`SELECT location_id FROM rust_blobs WHERE app_id = '${id}'`).map((r) => r[0])));

    out.files += files.size;
    for (const loc of files) {
      const place = placeOf(markers.get(loc));
      if (!found.get(place)?.has(loc)) out.i1.push(`${tag}: $files ${loc} has no object in ${place}`);
    }
    for (const [place, locs] of found) {
      for (const loc of locs) {
        if (loc.startsWith("stream-")) continue;
        out.objects++;
        if (!files.has(loc) && !queue.has(loc)) out.i2.push(`${tag}: object ${loc} in ${place} has no $files row and no sweep row`);
        const expected = placeOf(markers.get(loc));
        if (expected !== place) out.i3.push(`${tag}: object ${loc} is in ${place} but its marker says ${expected}`);
      }
    }
  }
  return out;
}
export { objectKey };
