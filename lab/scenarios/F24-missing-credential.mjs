import { scenario, L } from "../lib/scenario.mjs";
import { spawnSync } from "node:child_process";
await scenario("F24", "configuration: a destination listed without bucket or keys", async (t) => {
  if (!L.IS_PATCH) t.na("needs named destinations");
  const boot = (env) => {
    const r = spawnSync(`/out/${L.BIN}/instant-server`, [], {
      env: { PATH: process.env.PATH, DATABASE_URL: L.DB, PORT: "8999", BASE_URL: "http://runner:8999", ...env },
      encoding: "utf8",
      timeout: 20000,
    });
    return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
  };
  const cases = [
    [{ S3_DESTINATIONS: "nokey", S3_DEST_NOKEY_BUCKET: "b" }, "S3_DEST_NOKEY_ACCESS_KEY_ID and S3_DEST_NOKEY_SECRET_ACCESS_KEY are required (named destinations use static keys)"],
    [{ S3_DESTINATIONS: "nobucket" }, "S3_DEST_NOBUCKET_BUCKET is required"],
    [{ S3_DESTINATIONS: "Bad-Name" }, 'S3_DESTINATIONS: "Bad-Name" is not a valid destination name'],
    [{ S3_DESTINATIONS: "x", S3_DEST_X_BUCKET: "b", S3_DEST_X_ACCESS_KEY_ID: "k", S3_DEST_X_SECRET_ACCESS_KEY: "lab-very-secret-value", S3_DEST_X_ENDPOINT: "not a url" }, "S3_DEST_X_ENDPOINT: "],
  ];
  for (const [env, msg] of cases) {
    const r = boot(env);
    t.expect(r.code !== 0 && r.code !== null, `${JSON.stringify(env)} -> the process exits with a failure (code ${r.code})`);
    t.expect(r.out.includes(msg), `and says: ${msg}`);
    t.expect(!r.out.includes("lab-very-secret-value"), "without echoing a secret key");
  }
});
