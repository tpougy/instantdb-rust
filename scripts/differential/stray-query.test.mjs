// Self-test for lib.mjs reaskStrayQuery, fuzz-perms' handling of a query
// legacy's refresh registered again after the session removed it. Fuzz-perms
// seed 7 op 423 (scheduled run 51772757813): ADM had asked {"pz":{}} one-shot
// at ops 174 and 264, an admin write at op 422 refreshed the stray, and the
// subscribe at op 423 answered add-query-exists both before and after the
// harness removed it. Pins that this is asked again, and what must keep
// failing.
import assert from "node:assert/strict";
import { STRAY_QUERY_ATTEMPTS, reaskStrayQuery } from "./lib.mjs";

const exists = { op: "add-query-exists" };
const ok = { op: "add-query-ok" };
const error = { op: "error", type: "validation-failed", status: 400 };

// Answers an add-query with `answers` in order; returns the reply the harness
// compares and the ops it sent.
async function run(answers, stray = true) {
  const sent = ["add"];
  const left = [...answers];
  const { reply, strays } = await reaskStrayQuery(left.shift(), {
    stray,
    remove: async () => void sent.push("remove"),
    ask: async () => (sent.push("add"), left.shift()),
  });
  return { reply, strays, sent };
}

// seed 7 op 423: the refresh registers the query again after the first removal
assert.deepEqual(await run([exists, exists, ok]), { reply: ok, strays: 2, sent: ["add", "remove", "add", "remove", "add"] });
// the single stray, and no stray at all
assert.deepEqual(await run([exists, ok]), { reply: ok, strays: 1, sent: ["add", "remove", "add"] });
assert.deepEqual(await run([ok]), { reply: ok, strays: 0, sent: ["add"] });
// an error is an outcome, not a stray, first or after a removal
assert.deepEqual(await run([error]), { reply: error, strays: 0, sent: ["add"] });
assert.deepEqual(await run([exists, error]), { reply: error, strays: 1, sent: ["add", "remove", "add"] });
// a query that never goes away is still reported
{
  const { reply, strays, sent } = await run(Array(9).fill(exists));
  assert.deepEqual(reply, exists);
  assert.equal(strays, STRAY_QUERY_ATTEMPTS);
  assert.equal(sent.filter((op) => op === "add").length, 1 + STRAY_QUERY_ATTEMPTS);
}
// this server, a held subscription, a query never asked: compared as answered
assert.deepEqual(await run([exists, ok], false), { reply: exists, strays: 0, sent: ["add"] });

console.log("stray-query: a removed query legacy's refresh registers again, even twice, is asked again; other add-query-exists still fail");
