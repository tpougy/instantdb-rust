// Creates the lab buckets: `media` on both stores (same name on purpose),
// `media2` on RustFS (the "same name, other bucket" scenario) and the default
// S3 bucket on MinIO.
import { STORES, makeBucket, waitFor, s3raw } from "./lab.mjs";
for (const store of ["rfs", "rfs2", "mio", "default"]) {
  await waitFor(`${store} to answer`, async () => (await s3raw(store, "GET", "/")).status < 500, 60000);
  await makeBucket(store);
  console.log(`bucket ${STORES[store].bucket} on ${STORES[store].endpoint}`);
}
