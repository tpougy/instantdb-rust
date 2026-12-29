// Scenario harness: one process per scenario, one RESULT line at the end.
//   PASS  every expectation held and the three invariants hold
//   FAIL  an expectation or an invariant failed (the line says which)
//   N/A   the scenario does not apply to this binary/profile
import * as L from "./lab.mjs";
import { checkInvariants } from "./invariants.mjs";

class NotApplicable extends Error {}

export async function scenario(id, title, fn) {
  const failures = [];
  const notes = [];
  const apps = [];
  let inv = null;
  let touchedNodes = false;
  const t = {
    id,
    apps,
    app(title = id) {
      const a = L.createApp(`${id} ${title}`);
      apps.push(a);
      return a;
    },
    expect(cond, msg) {
      console.log(`${cond ? "ok  " : "FAIL"}: ${msg}`);
      if (!cond) failures.push(msg);
      return !!cond;
    },
    eq(actual, expected, msg) {
      return t.expect(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    },
    note(msg) {
      console.log(`note: ${msg}`);
      notes.push(msg);
    },
    na(reason) {
      throw new NotApplicable(reason);
    },
    /** Restart a node with different env / binary; undone when the scenario ends. */
    async reconfigure(node, env) {
      touchedNodes = true;
      await L.reconfigure(node, env);
    },
    /** An intermediate check; the harness always runs the final one itself. */
    async invariants(opts) {
      const r = await checkInvariants(apps, opts);
      for (const k of ["i1", "i2", "i3"]) for (const v of r[k]) console.log(`(intermediate) ${k.toUpperCase()} violated: ${v}`);
      return r;
    },
  };
  let status = "PASS";
  let detail = "";
  const t0 = Date.now();
  try {
    console.log(`=== ${id} ${title} [bin=${L.BIN} profile=${L.PROFILE}]`);
    await fn(t);
    await L.resetToxics();
    for (const p of ["rustfs", "minio", "pg"]) await L.proxyEnabled(p, true);
    inv = await checkInvariants(apps);
    for (const k of ["i1", "i2", "i3"]) for (const v of inv[k]) console.log(`${k.toUpperCase()} violated: ${v}`);
  } catch (e) {
    if (e instanceof NotApplicable) {
      status = "N/A";
      detail = e.message;
    } else {
      console.log(e.stack || String(e));
      failures.push(`scenario error: ${e.message}`);
    }
  } finally {
    try {
      await L.resetToxics();
      for (const p of ["rustfs", "minio", "pg"]) await L.proxyEnabled(p, true);
      if (touchedNodes || L.overridden().length) {
        for (const n of ["node1", "node2", "node3"]) await L.reconfigure(n, null);
      }
      for (const n of ["node1", "node2", "node3"]) {
        if (!L.nodeState(n).Running) L.docker("start", L.container(n));
        await L.healthy(n);
      }
    } catch (e) {
      console.log(`cleanup error: ${e.message}`);
    }
  }
  const iv = (k) => (status === "N/A" || !inv ? "-" : inv[k].length ? `VIOLATED(${inv[k].length})` : "ok");
  if (status !== "N/A") {
    const invFail = inv && (inv.i1.length || inv.i2.length || inv.i3.length);
    if (failures.length || invFail) status = "FAIL";
    detail = [...failures, ...(inv ? ["i1", "i2", "i3"].filter((k) => inv[k].length).map((k) => `${k.toUpperCase()}: ${inv[k][0]}`) : [])].join(" | ");
  }
  const clean = (s) => String(s).replace(/[\t\n]/g, " ");
  console.log(
    "RESULT\t" +
      [id, status, iv("i1"), iv("i2"), iv("i3"), ((Date.now() - t0) / 1000).toFixed(1), clean(detail), clean(notes.join(" ; ")), clean(title)].join("\t"),
  );
  process.exit(0);
}
export { L };
