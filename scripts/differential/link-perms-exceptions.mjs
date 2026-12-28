// When legacy's crash on `linkedData.ref(...)` explains a transaction of
// fuzz-link-perms.mjs (docs/PARITY.md, exception `linked-ref-of-a-lookup`).
// link-perms-exceptions.test.mjs pins what this excuses and what it doesn't.
//
// A reverse `link` rule's `linkedData` is the forward entity with the steps
// applied (permissioned_transaction.clj:370), and the `id` step of an entity
// named by a lookup writes the lookup there: `ref-impl` can't parse it as a
// uuid (cel.clj:249-262) and the rule throws where it stands. This server
// reads the refs of the entity the lookup found. Which error legacy then
// answers, and what this server says instead, follows from that:
//   - the crash ends legacy's transaction at that check, so a later check that
//     throws too is only reported here (seed 106598);
//   - `<throws> && linkedData.ref(..)` has two errors on legacy, and cel-java
//     reports the left one. Here the ref has a value, which can decide the
//     rule against that error (seed 106589).

const REF_CRASH = "Function '_ref' failed with arg(s)";
const UNBOUND = "Tried to evaluate a cel program that used unknown variables";
// the generator's atoms that always throw, by the code of their error
const THROWS = { DIVIDE_BY_ZERO: "1 / 0 == 1", ATTRIBUTE_NOT_FOUND: "data.missing.x == 1" };

const bare = (name) => name.replace("~", "");
const isLookup = (name) => name.startsWith("~");

export const linkedRefCrash = (l) =>
  l.check.type === "permission-evaluation-failed" &&
  l.check.hint?.error?.type === "INTERNAL_ERROR" &&
  JSON.stringify(l.check).includes(REF_CRASH);

/// the entities whose `id` is a lookup once the steps are applied: the last
/// `id` step decides. link / unlink only write one for an entity they name by
/// a lookup, the other writes always do
function idIsLookup(steps) {
  const out = new Map();
  for (const [action, , name] of steps) {
    if (action === "delete" || action === "ruleParams") continue;
    if (isLookup(name) || (action !== "link" && action !== "unlink")) out.set(bare(name), isLookup(name));
  }
  return out;
}

/// the links whose reverse rule crashes on legacy, with the rules of both sides
function crashingLinks(w, steps) {
  const lookups = idIsLookup(steps);
  const ruleOf = (side, label) => {
    const rules = w.rules[side]?.allow?.link;
    return rules?.[label] ?? rules?.$default;
  };
  const out = [];
  for (const [action, side, name, obj] of steps) {
    if (action !== "link") continue;
    for (const [label, targets] of Object.entries(obj)) {
      const a = w.attrs[`${side}.${label}`];
      if (!a) continue;
      for (const target of targets) {
        const [fwd, rev] = a.reverse ? [target, name] : [name, target];
        const rule = ruleOf(a.to, a.rev);
        if (!lookups.get(bare(fwd)) || typeof rule !== "string" || !rule.includes("linkedData.ref(")) continue;
        out.push({ rule, fwdRule: ruleOf(a.side, a.label), fwdNs: w.ns[a.side], revNs: w.ns[a.to], revEid: w.eids[bare(rev)] });
      }
    }
  }
  return out;
}

const names = (e, ns, action) => e?.hint?.rule?.[0] === ns && e.hint.rule[1] === action;

/// Whether `l`, legacy's outcome of `op`, is that crash and `r` is what this
/// server answers without it. `l` may already name the reverse rule by its own
/// namespace (`reverse-error-rule`).
export function lookupRefCrash(w, op, l, r) {
  const failed = (e) => e?.type === "permission-evaluation-failed";
  if (!failed(l.check) || !failed(l.reply) || ![200, 400].includes(r.check.status)) return false;
  const code = l.check.hint?.error?.type;
  if (l.reply.hint?.error?.type !== code) return false;
  return crashingLinks(w, op.steps).some((link) => {
    const named = (e) => names(e, link.fwdNs, "link") || names(e, link.revNs, "link");
    if (!named(l.check) || !named(l.reply)) return false;
    // our own internal errors are only fine for another rule that reads a
    // `linkedData` that doesn't exist
    for (const e of [r.check, r.reply])
      if (failed(e) && e.hint?.error?.type === "INTERNAL_ERROR" && names(e, link.revNs, "link")) return false;
    if (r.check.hint?.error?.type === "INTERNAL_ERROR" && r.check.hint.error.hint !== UNBOUND) return false;
    if (linkedRefCrash(l)) return true;
    // the crash behind another error of the same rule: only where the ref's
    // value decides the rule, and never an error the forward rule can raise
    const throws = THROWS[code];
    const connective = ["&&", "||"].find((o) => throws && link.rule.startsWith(`${throws} ${o} `));
    if (!connective || String(link.fwdRule).includes(throws)) return false;
    if (r.check.status !== 200) return !names(r.check, link.revNs, "link");
    return (r.check.checks ?? []).some(
      (c) => c.action === "link" && c.etype === link.revNs && c.eid === link.revEid && c["check-result"] === (connective === "||"),
    );
  });
}
