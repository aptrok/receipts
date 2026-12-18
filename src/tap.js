// The part of Receipts that watches one conversation between an agent app and one tool server,
// whatever carries it (stdio, HTTP, a hosted server). It records every change and answers an
// exact repeat of a call that already went through, instead of passing it on.
import * as store from "./store.js";
import { classify } from "./classify.js";
import { ago, friendlyClient } from "./describe.js";

function snippet(result) {
  if (!result) return undefined;
  let text = "";
  if (Array.isArray(result.content))
    text = result.content.filter((c) => c && c.type === "text").map((c) => c.text).join(" ");
  if (!text && result.structuredContent) text = JSON.stringify(result.structuredContent);
  text = String(text).replace(/\s+/g, " ").trim();
  return text ? (text.length > 280 ? text.slice(0, 279) + "…" : text) : undefined;
}

// Stripe-shaped answers carry the exact amount and currency, in minor units.
export function amountFromResult(result) {
  let o = result?.structuredContent;
  if (!o && Array.isArray(result?.content)) {
    const text = result.content.find((c) => c && c.type === "text")?.text;
    if (typeof text === "string" && text.length < 200000 && text.trimStart().startsWith("{")) {
      try {
        o = JSON.parse(text);
      } catch {}
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
  const amount = typeof o.amount === "string" && /^\d+$/.test(o.amount) ? Number(o.amount) : o.amount;
  if (typeof amount !== "number" || typeof o.currency !== "string" || !/^[a-z]{3}$/i.test(o.currency)) return undefined;
  if (typeof o.object !== "string") return undefined;
  return { value: amount, currency: o.currency.toLowerCase(), minor: true };
}

export function stopMessage(server, tool, prev) {
  const why = prev.running
    ? `it exactly repeats a ${tool} call that is still running (it started ${ago(prev.t)}), so sending it again could do it twice`
    : `it exactly repeats a ${tool} call that went through ${ago(prev.t)}, so running it again would do it twice`;
  return (
    `Receipts stopped this call: ${why}. Treat the first call as done. ` +
    `If the person wants it done again, ask them to allow it once in Receipts (npx @aptrok/receipts open), then call again.`
  );
}

// via: where the call came through, e.g. "hosted" for `receipts serve`. Shown on the page.
export function createTap({ name, windowMs = 10 * 60 * 1000, guard = true, via } = {}) {
  const tools = new Map(); // tool name -> classification, from the server's own tool list
  const calls = new Map(); // request id -> the change it started
  const lists = new Set(); // request ids of tools/list
  const inflight = new Map(); // call key -> { id, t } for guarded calls waiting on an answer
  let client = "";

  const idKey = (id) => `${typeof id}:${id}`;
  const now = () => new Date().toISOString();
  const base = () => ({ v: 1, server: name, client, ...(via ? { via } : {}) });

  // Returns a message to answer the app with instead of passing the call on, or null.
  function onCall(msg, mayStop = true) {
    const tool = String(msg.params?.name ?? "");
    const args = msg.params?.arguments ?? {};
    const meta = tools.get(tool) || classify(tool);
    if (meta.kind === "read") {
      store.append({ ...base(), t: now(), phase: "read", tool });
      return null;
    }
    const key = store.callKey(name, tool, args);
    const id = store.newId();
    if (guard && mayStop && meta.guarded) {
      let prev = inflight.get(key);
      prev = prev && Date.now() - Date.parse(prev.t) <= windowMs ? { ...prev, running: true } : null;
      prev = prev || store.recentOk(key, windowMs);
      if (prev && !store.consumeAllowance(key)) {
        store.append({
          ...base(), id, t: now(), phase: "blocked", tool, tags: meta.tags, args: store.clean(args),
          key, repeatOf: prev.id, repeatT: prev.t, amount: prev.amount,
        });
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: stopMessage(name, tool, prev) }], isError: true },
        };
      }
    }
    const t = now();
    store.append({ ...base(), id, t, phase: "start", tool, tags: meta.tags, args: store.clean(args), key });
    calls.set(idKey(msg.id), { id, key, start: Date.now(), guarded: meta.guarded, money: meta.money });
    if (meta.guarded) inflight.set(key, { id, t });
    return null;
  }

  function onAnswer(msg) {
    const k = idKey(msg.id);
    if (lists.has(k)) {
      lists.delete(k);
      if (Array.isArray(msg.result?.tools)) {
        for (const t of msg.result.tools) if (t && t.name) tools.set(t.name, classify(t.name, t.annotations, t));
        store.saveInventory(name, [...tools.values()], { ...(client ? { client } : {}), ...(via ? { via } : {}) });
      }
      return;
    }
    const c = calls.get(k);
    if (!c) return;
    calls.delete(k);
    if (c.guarded) inflight.delete(c.key);
    const ok = !msg.error && !msg.result?.isError;
    store.append({
      v: 1, id: c.id, t: now(), phase: "end", status: ok ? "ok" : "error", ms: Date.now() - c.start, key: c.key,
      result: ok ? snippet(msg.result) : undefined,
      amount: ok && c.money ? amountFromResult(msg.result) : undefined,
      error: ok ? undefined : String(msg.error?.message || snippet(msg.result) || "Error").slice(0, 280),
    });
  }

  return {
    // A message (or batch) from the app. Returns the answer to send back instead of passing it on, or null.
    fromClient(msg) {
      if (!msg || typeof msg !== "object") return null;
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        if (!m || typeof m !== "object") continue;
        if (m.method === "initialize") client = friendlyClient(m.params?.clientInfo?.name);
        if (m.method === "tools/list" && m.id != null) lists.add(idKey(m.id));
      }
      // Batches are rare in MCP; record them but never answer part of one ourselves.
      if (Array.isArray(msg)) {
        for (const m of msg) if (m?.method === "tools/call" && m.id != null) onCall(m, false);
        return null;
      }
      if (msg.method === "tools/call" && msg.id != null) return onCall(msg);
      return null;
    },
    // A message (or batch) from the server, on its way to the app.
    fromServer(msg) {
      if (!msg || typeof msg !== "object") return;
      for (const m of Array.isArray(msg) ? msg : [msg]) if (m && m.id != null && !m.method) onAnswer(m);
    },
    // A request that never got an answer because the connection to the server failed.
    failed(id, message) {
      onAnswer({ id, error: { message } });
    },
    get client() {
      return client;
    },
  };
}
