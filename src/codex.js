// Codex keeps its tool servers in TOML (~/.codex/config.toml), as [mcp_servers.<name>] tables.
// This reads those tables and rewrites only the lines Receipts changes, leaving the rest of the
// file as it was. Anything it doesn't fully understand makes the file read-only to Receipts.

// ---------- reading values ----------

class Unsupported extends Error {}

function parseString(src, i) {
  const q = src[i];
  if (src.startsWith(q.repeat(3), i)) throw new Unsupported("multi-line strings");
  let out = "";
  i++;
  while (i < src.length) {
    const c = src[i];
    if (c === q) return [out, i + 1];
    if (c === "\n") break;
    if (q === '"' && c === "\\") {
      const n = src[i + 1];
      const map = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\", e: "\x1b" };
      if (n in map) {
        out += map[n];
        i += 2;
      } else if (n === "u" || n === "U") {
        const len = n === "u" ? 4 : 8;
        out += String.fromCodePoint(parseInt(src.slice(i + 2, i + 2 + len), 16));
        i += 2 + len;
      } else throw new Unsupported("escape");
      continue;
    }
    out += c;
    i++;
  }
  throw new Unsupported("unterminated string");
}

const skipWs = (src, i, newlines = false) => {
  for (;;) {
    while (i < src.length && (src[i] === " " || src[i] === "\t" || (newlines && (src[i] === "\n" || src[i] === "\r")))) i++;
    if (newlines && src[i] === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    return i;
  }
};

function parseKey(src, i) {
  const parts = [];
  for (;;) {
    i = skipWs(src, i);
    if (src[i] === '"' || src[i] === "'") {
      const [s, j] = parseString(src, i);
      parts.push(s);
      i = j;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
      if (!m) throw new Unsupported("key");
      parts.push(m[0]);
      i += m[0].length;
    }
    i = skipWs(src, i);
    if (src[i] !== ".") return [parts, i];
    i++;
  }
}

function parseValue(src, i) {
  i = skipWs(src, i);
  const c = src[i];
  if (c === '"' || c === "'") return parseString(src, i);
  if (c === "[") {
    const out = [];
    i = skipWs(src, i + 1, true);
    while (src[i] !== "]") {
      const [v, j] = parseValue(src, i);
      out.push(v);
      i = skipWs(src, j, true);
      if (src[i] === ",") i = skipWs(src, i + 1, true);
      else if (src[i] !== "]") throw new Unsupported("array");
    }
    return [out, i + 1];
  }
  if (c === "{") {
    const out = {};
    i = skipWs(src, i + 1);
    while (src[i] !== "}") {
      const [k, j] = parseKey(src, i);
      if (src[j] !== "=") throw new Unsupported("inline table");
      const [v, l] = parseValue(src, j + 1);
      setPath(out, k, v);
      i = skipWs(src, l);
      if (src[i] === ",") i = skipWs(src, i + 1);
      else if (src[i] !== "}") throw new Unsupported("inline table");
    }
    return [out, i + 1];
  }
  const m = /^(true|false|[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?)/.exec(src.slice(i));
  if (!m) throw new Unsupported("value");
  const v = m[1] === "true" ? true : m[1] === "false" ? false : Number(m[1].replace(/_/g, ""));
  return [v, i + m[0].length];
}

function setPath(o, keys, v) {
  let t = o;
  for (const k of keys.slice(0, -1)) t = t[k] = t[k] && typeof t[k] === "object" ? t[k] : {};
  t[keys[keys.length - 1]] = v;
}

// ---------- the file, as tables ----------

// Every [mcp_servers.<name>] table (and its sub-tables), with the line range each covers.
export function parseCodex(text) {
  const lines = text.split("\n");
  const servers = {};
  let current = null; // { name, sub }
  let unsupported = null;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("[[")) {
      current = null;
      if (/^\[\[\s*mcp_servers/.test(t)) unsupported = "an array of mcp_servers tables";
      continue;
    }
    if (t.startsWith("[")) {
      try {
        const [keys, j] = parseKey(t, 1);
        if (t[j] !== "]" || !/^\]\s*(#.*)?$/.test(t.slice(j))) throw new Unsupported("table header");
        current = null;
        if (keys[0] === "mcp_servers") {
          if (keys.length === 1) unsupported = "servers written as inline tables";
          else if (keys.length > 3) unsupported = "deeply nested server settings";
          else {
            const s = (servers[keys[1]] = servers[keys[1]] || { entry: {}, blocks: [] });
            current = { name: keys[1], sub: keys[2] };
            s.blocks.push({ start: n, end: n + 1, sub: keys[2] });
            if (keys[2]) s.entry[keys[2]] = s.entry[keys[2]] || {};
          }
        }
      } catch (e) {
        if (/^\[\s*"?mcp_servers/.test(t)) unsupported = e.message;
        current = null;
      }
      continue;
    }
    if (!current) {
      // A value that runs over several lines still belongs to whatever came before; skip it.
      continue;
    }
    const s = servers[current.name];
    const block = s.blocks[s.blocks.length - 1];
    try {
      // Values may span lines (arrays): parse from this line on.
      const rest = lines.slice(n).join("\n");
      const [keys, j] = parseKey(rest, 0);
      if (rest[j] !== "=") throw new Unsupported("key/value");
      const [v, k] = parseValue(rest, j + 1);
      const after = rest.slice(k).split("\n")[0];
      if (!/^\s*(#.*)?$/.test(after)) throw new Unsupported("trailing text");
      const used = rest.slice(0, k).split("\n").length - 1;
      setPath(current.sub ? s.entry[current.sub] : s.entry, keys, v);
      (block.keys = block.keys || []).push({ key: keys.join("."), start: n, end: n + used + 1 });
      n += used;
      block.end = n + 1;
    } catch (e) {
      unsupported = `${current.name}: ${e.message}`;
    }
  }
  return { servers, unsupported };
}

// ---------- writing values ----------

const str = (s) => JSON.stringify(String(s)).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const bareKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : str(k));
export function toToml(v) {
  if (Array.isArray(v)) return `[${v.map(toToml).join(", ")}]`;
  if (v && typeof v === "object") {
    const parts = Object.entries(v).map(([k, x]) => `${bareKey(k)} = ${toToml(x)}`);
    return parts.length ? `{ ${parts.join(", ")} }` : "{}";
  }
  if (typeof v === "string") return str(v);
  return String(v);
}

// Rewrites one server's settings in place: changed keys on their own lines, removed keys and
// sub-tables taken out, new keys added at the end of the server's main table.
function rewriteServer(lines, info, next) {
  const before = info.entry;
  const edits = []; // { start, end, text: string[] }
  const main = info.blocks.find((b) => !b.sub);
  const subs = info.blocks.filter((b) => b.sub);
  const added = [];

  // Sub-tables (env, http_headers, ...) become inline values on the main table when they change.
  for (const b of subs) {
    if (JSON.stringify(before[b.sub]) === JSON.stringify(next[b.sub])) continue;
    edits.push({ start: b.start, end: b.end, text: [] });
    if (next[b.sub] !== undefined) added.push(`${bareKey(b.sub)} = ${toToml(next[b.sub])}`);
  }
  const subNames = new Set(subs.map((b) => b.sub));
  for (const k of main?.keys || []) {
    const top = k.key.split(".")[0];
    if (k.key.includes(".")) {
      if (JSON.stringify(before[top]) !== JSON.stringify(next[top])) throw new Unsupported("dotted keys");
      continue;
    }
    if (JSON.stringify(before[top]) === JSON.stringify(next[top])) continue;
    edits.push({ start: k.start, end: k.end, text: next[top] === undefined ? [] : [`${bareKey(top)} = ${toToml(next[top])}`] });
  }
  for (const [k, v] of Object.entries(next))
    if (!(k in before) && !subNames.has(k) && v !== undefined) added.push(`${bareKey(k)} = ${toToml(v)}`);
  if (added.length) {
    if (!main) throw new Unsupported("server with only sub-tables");
    let at = main.end;
    while (at > main.start + 1 && !lines[at - 1].trim()) at--;
    edits.push({ start: at, end: at, text: added });
  }
  return edits;
}

// changes: { name: nextEntry }. Returns the new text.
export function writeCodex(text, changes) {
  const lines = text.split("\n");
  const { servers, unsupported } = parseCodex(text);
  if (unsupported) throw new Unsupported(unsupported);
  const edits = [];
  for (const [name, next] of Object.entries(changes)) edits.push(...rewriteServer(lines, servers[name], next));
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const e of edits) lines.splice(e.start, e.end - e.start, ...e.text);
  return lines.join("\n");
}

export { Unsupported };
