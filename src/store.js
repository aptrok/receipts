// Everything Receipts keeps lives in one folder on this computer, as plain files:
//   YYYY-MM-DD.jsonl  one line per event (a change started, ended, was stopped, or a read)
//   tools.json        what each tool server can do, from its last tool list
//   allow.json        repeats a person has allowed once
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";

export const dir = () => process.env.RECEIPTS_DIR || path.join(os.homedir(), ".aptrok", "receipts");
export const prettyDir = () => dir().replace(os.homedir(), "~");

const pad = (n) => String(n).padStart(2, "0");
export const dayName = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayFile = (d) => path.join(dir(), `${dayName(d)}.jsonl`);

export const newId = () => "r_" + randomBytes(4).toString("hex");

function ensureDir() {
  fs.mkdirSync(dir(), { recursive: true });
}

export function append(event) {
  try {
    ensureDir();
    fs.appendFileSync(dayFile(new Date(event.t || Date.now())), JSON.stringify(event) + "\n");
  } catch {
    // Never let record keeping break the agent's tools.
  }
}

function writeAtomic(file, data) {
  ensureDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// ---------- the same call, reduced to a short key ----------

function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}

export const callKey = (server, tool, args) =>
  createHash("sha256").update(`${server}\n${tool}\n${canonical(args || {})}`).digest("hex").slice(0, 16);

// ---------- arguments, trimmed and with secrets hidden ----------

const SECRET = /pass(word)?|secret|token|api[_-]?key|authorization|auth|cookie|private[_-]?key|cvc|cvv|card[_-]?number/i;

export function clean(v, depth = 0, key = "") {
  if (key && SECRET.test(key)) return "••••••";
  if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + "…" : v;
  if (Array.isArray(v)) {
    if (depth > 3) return "[…]";
    const a = v.slice(0, 20).map((x) => clean(x, depth + 1));
    if (v.length > 20) a.push(`… ${v.length - 20} more`);
    return a;
  }
  if (v && typeof v === "object") {
    if (depth > 3) return "{…}";
    const o = {};
    for (const k of Object.keys(v).slice(0, 40)) o[k] = clean(v[k], depth + 1, k);
    return o;
  }
  return v;
}

// ---------- reading events back ----------

function files() {
  try {
    return fs.readdirSync(dir()).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return [];
  }
}

function parseLines(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

// days: 1 = today only, 7 = this week, 0 = everything
export function readEvents(days = 1) {
  let list = files();
  if (days > 0) {
    const from = new Date();
    from.setDate(from.getDate() - (days - 1));
    const first = dayName(from);
    list = list.filter((f) => f.slice(0, 10) >= first);
  }
  const out = [];
  for (const f of list) {
    try {
      out.push(...parseLines(fs.readFileSync(path.join(dir(), f), "utf8")));
    } catch {}
  }
  return out;
}

// The last bytes of today's (and, just after midnight, yesterday's) file are enough to find recent calls.
function recentEvents(windowMs) {
  const now = new Date();
  const days = [now];
  const since = new Date(now.getTime() - windowMs);
  if (dayName(since) !== dayName(now)) days.unshift(since);
  const out = [];
  for (const d of days) {
    const f = dayFile(d);
    try {
      const size = fs.statSync(f).size;
      const len = Math.min(size, 512 * 1024);
      const fd = fs.openSync(f, "r");
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      let text = buf.toString("utf8");
      if (len < size) text = text.slice(text.indexOf("\n") + 1);
      out.push(...parseLines(text));
    } catch {}
  }
  return out;
}

// The latest call with this key that went through within the window, if any.
export function recentOk(key, windowMs) {
  const since = Date.now() - windowMs;
  let hit = null;
  for (const e of recentEvents(windowMs)) {
    if (e.phase === "end" && e.status === "ok" && e.key === key && Date.parse(e.t) >= since) hit = e;
  }
  return hit;
}

// Joins the start, end and stopped events into one receipt per change.
export function receipts(events) {
  const byId = new Map();
  let reads = 0;
  for (const e of events) {
    if (e.phase === "read") {
      reads++;
      continue;
    }
    if (!e.id) continue;
    const r = byId.get(e.id) || { id: e.id };
    if (e.phase === "start" || e.phase === "blocked") {
      Object.assign(r, {
        t: e.t, server: e.server, tool: e.tool, tags: e.tags || [], args: e.args, key: e.key, client: e.client,
      });
      if (e.phase === "blocked") Object.assign(r, { status: "blocked", repeatOf: e.repeatOf, repeatT: e.repeatT });
      else if (!r.status) r.status = "pending";
    } else if (e.phase === "end") {
      Object.assign(r, { status: e.status, ms: e.ms, result: e.result, error: e.error, amount: e.amount, endT: e.t });
      if (!r.key) r.key = e.key;
    }
    byId.set(e.id, r);
  }
  const list = [...byId.values()].filter((r) => r.t).sort((a, b) => (a.t < b.t ? 1 : -1));
  const stale = Date.now() - 10 * 60 * 1000;
  for (const r of list) if (r.status === "pending" && Date.parse(r.t) < stale) r.status = "unknown";
  return { list, reads };
}

// ---------- what each server can do ----------

const toolsFile = () => path.join(dir(), "tools.json");

export function inventory() {
  return readJSON(toolsFile(), { servers: {} });
}

export function saveInventory(server, tools, extra = {}) {
  try {
    const inv = inventory();
    inv.servers = inv.servers || {};
    inv.servers[server] = { ...(inv.servers[server] || {}), ...extra, updated: new Date().toISOString(), tools };
    writeAtomic(toolsFile(), JSON.stringify(inv, null, 2) + "\n");
  } catch {}
}

// ---------- repeats a person allowed once ----------

const allowFile = () => path.join(dir(), "allow.json");

export function allow(key, minutes = 30) {
  const a = readJSON(allowFile(), {});
  const now = Date.now();
  for (const k of Object.keys(a)) if (Date.parse(a[k]) < now) delete a[k];
  a[key] = new Date(now + minutes * 60 * 1000).toISOString();
  writeAtomic(allowFile(), JSON.stringify(a, null, 2) + "\n");
}

export function consumeAllowance(key) {
  const a = readJSON(allowFile(), {});
  if (!a[key]) return false;
  const live = Date.parse(a[key]) > Date.now();
  delete a[key];
  try {
    writeAtomic(allowFile(), JSON.stringify(a, null, 2) + "\n");
  } catch {}
  return live;
}

export function allowances() {
  const a = readJSON(allowFile(), {});
  const now = Date.now();
  return Object.fromEntries(Object.entries(a).filter(([, v]) => Date.parse(v) > now));
}
