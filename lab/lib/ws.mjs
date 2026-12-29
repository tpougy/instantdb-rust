// Minimal runtime websocket client, after scripts/streams-test.mjs.
import { uuid } from "./lab.mjs";
export function connect(node, appId) {
  const ws = new WebSocket(`${node.replace("http", "ws")}/runtime/session?app_id=${appId}`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      inbox.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const [pred, resolve] = waiters[i];
        if (pred(m)) {
          waiters.splice(i, 1);
          resolve(m);
        }
      }
    }
  };
  const send = (msg) => {
    const withId = { "client-event-id": uuid(), ...msg };
    ws.send(JSON.stringify(withId));
    return withId["client-event-id"];
  };
  const waitFor = (pred, timeout = 15000) =>
    new Promise((resolve, reject) => {
      const existing = inbox.find(pred);
      if (existing) return resolve(existing);
      const t = setTimeout(() => reject(new Error(`ws timeout; inbox: ${JSON.stringify(inbox).slice(0, 600)}`)), timeout);
      waiters.push([pred, (m) => (clearTimeout(t), resolve(m))]);
    });
  return { ws, send, waitFor, inbox, open: new Promise((r) => (ws.onopen = r)) };
}
