// Self-test for link-perms-exceptions.mjs. Scheduled runs 52135533892
// (linkperms seed 106589) and 52162294498 (seed 106598) reached legacy's
// documented crash on the `linkedData.ref` of an entity named by a lookup next
// to a second error, so the crash wasn't what the two servers' replies showed.
// Pins both shapes and, above all, what must keep failing.
import assert from "node:assert/strict";
import { lookupRefCrash } from "./link-perms-exceptions.mjs";

const CRASH = "evaluation error at <input>:35: Function '_ref' failed with arg(s) 'instant.db.cel.DataCelMap@7fb7f9de, project.name'";
const UNBOUND = "Tried to evaluate a cel program that used unknown variables";
const DIV = "evaluation error at <input>:2: / by zero";
const link = (side, to, label, rev) => ({
  [`${side}.${label}`]: { side, to, label, rev },
  [`${to}.${rev}`]: { side, to, label, rev, reverse: true },
});
const world = (rules) => ({
  ns: { T: "lt1", P: "lp1" },
  eids: { t1: "T1", t2: "T2", p1: "P1", p2: "P2", pn: "PN" },
  attrs: { ...link("T", "P", "project", "tasks"), ...link("T", "P", "watch", "watchers"), ...link("T", "T", "parent", "children") },
  rules,
});
const threw = (ns, action, type, hint) => {
  const e = (cause) => ({ status: 400, type: "permission-evaluation-failed", message: cause, hint: { rule: [ns, action], error: { type, message: cause, hint: cause } } });
  return { check: e(hint), reply: e("You may have a typo") };
};
const checked = (result, over = {}) => ({
  check: { status: 200, checks: [{ action: "link", etype: "lp1", eid: "P1", "check-result": result, ...over }] },
  reply: result ? { op: "transact-ok" } : { status: 400, type: "permission-denied" },
});

// --- seed 106598: the crash comes first, a later unlink rule throws here
const w98 = world({
  T: { allow: { unlink: { watch: "linkedData.name == 'p2'" } } },
  P: { allow: { link: { tasks: "true", watchers: "ruleParams.k == 2 || linkedData.ref('project.name') == ['p1']" } } },
});
const op98 = { steps: [["link", "T", "~t2", { watch: ["p1"] }], ["unlink", "T", "t2", { watch: ["pn"] }]] };
const crash = threw("lt1", "link", "INTERNAL_ERROR", CRASH);
const unbound = threw("lt1", "unlink", "INTERNAL_ERROR", UNBOUND);
assert.ok(lookupRefCrash(w98, op98, crash, unbound), "seed 106598");
assert.ok(lookupRefCrash(w98, op98, crash, checked(true)), "the crash alone");
assert.ok(lookupRefCrash(w98, op98, crash, checked(false)));
// the lookup may be another step's name for the entity
const viaUnlink = { steps: [["link", "P", "p1", { watchers: ["t2"] }], ["unlink", "T", "~t2", { watch: ["pn"] }]] };
assert.ok(lookupRefCrash(w98, viaUnlink, crash, unbound), "the id step of the unlink");

// our own rule must not throw that way, nor any rule for another reason
assert.equal(lookupRefCrash(w98, op98, crash, threw("lp1", "link", "INTERNAL_ERROR", UNBOUND)), false, "the same rule");
assert.equal(lookupRefCrash(w98, op98, crash, threw("lt1", "unlink", "INTERNAL_ERROR", CRASH)), false, "another internal error");
assert.equal(lookupRefCrash(w98, op98, crash, { check: { status: 500 }, reply: { status: 500 } }), false, "a 500");
// legacy naming another rule or another error is not the crash
assert.equal(lookupRefCrash(w98, op98, threw("lt1", "unlink", "INTERNAL_ERROR", CRASH), checked(true)), false, "legacy's unlink");
assert.equal(lookupRefCrash(w98, op98, threw("lt1", "link", "INTERNAL_ERROR", UNBOUND), checked(true)), false, "legacy's unbound variable");
assert.equal(lookupRefCrash(w98, op98, { ...crash, reply: { op: "transact-ok" } }, checked(true)), false, "legacy wrote it");
// without a lookup, or a ref on the rule that ran, nothing crashes
const byId = { steps: [["link", "T", "t2", { watch: ["p1"] }], ["unlink", "T", "t2", { watch: ["pn"] }]] };
assert.equal(lookupRefCrash(w98, byId, crash, unbound), false, "by id");
const lookupValue = { steps: [["link", "P", "p1", { watchers: ["~t2"] }]] };
assert.equal(lookupRefCrash(w98, lookupValue, crash, unbound), false, "a lookup in value position writes no id");
const idAgain = { steps: [["link", "T", "~t2", { watch: ["p1"] }], ["update", "T", "t2", {}]] };
assert.equal(lookupRefCrash(w98, idAgain, crash, unbound), false, "a later step writes the real id");
const otherLabel = { steps: [["link", "T", "~t2", { project: ["p1"] }]] };
assert.equal(lookupRefCrash(w98, otherLabel, crash, unbound), false, "the rule of `tasks` has no ref");
console.log("link-perms-exceptions: seed 106598 shape excused, its neighbours not");

// --- seed 106589: legacy names the error left of the crash
const rule89 = "1 / 0 == 1 && 'p2' in linkedData.ref('watch.name')";
const w89 = (rule, fwd) => world({ ...(fwd ? { T: { allow: { link: { project: fwd } } } } : {}), P: { allow: { link: { $default: rule } } } });
const op89 = { steps: [["link", "T", "~t2", { project: ["p1"] }], ["update", "P", "p1", { name: "new" }]] };
const divided = threw("lt1", "link", "DIVIDE_BY_ZERO", DIV);
assert.ok(lookupRefCrash(w89(rule89), op89, divided, checked(false)), "seed 106589");
assert.ok(lookupRefCrash(w89(rule89.replace("&&", "||")), op89, divided, checked(true)), "the same with ||");
assert.ok(lookupRefCrash(w89(rule89), op89, divided, unbound), "and a later check that throws here");

// only the value of the ref may decide the rule against the error
assert.equal(lookupRefCrash(w89(rule89), op89, divided, checked(true)), false, "&& can't be true");
assert.equal(lookupRefCrash(w89(rule89.replace("&&", "||")), op89, divided, checked(false)), false, "|| can't be false");
assert.equal(lookupRefCrash(w89(rule89), op89, divided, { ...checked(false), check: { status: 200, checks: [] } }), false, "the check is missing here");
assert.equal(lookupRefCrash(w89(rule89), op89, divided, checked(false, { eid: "P2" })), false, "it ran for another entity");
assert.equal(lookupRefCrash(w89("1 / 0 == 1"), op89, divided, checked(false)), false, "no ref in the rule");
assert.equal(lookupRefCrash(w89("1 / 0 == 1 ? true : linkedData.ref('watch.name') == []"), op89, divided, checked(false)), false, "a ternary always throws");
assert.equal(lookupRefCrash(w89(rule89), op89, threw("lt1", "link", "ATTRIBUTE_NOT_FOUND", "x"), checked(false)), false, "another error");
assert.equal(lookupRefCrash(w89(rule89, "1 / 0 == 1"), op89, divided, checked(false)), false, "the forward rule's own error");
assert.equal(lookupRefCrash(w89(rule89), { steps: [["link", "T", "t2", { project: ["p1"] }]] }, divided, checked(false)), false, "by id");
console.log("link-perms-exceptions: seed 106589 shape excused, its neighbours not");
