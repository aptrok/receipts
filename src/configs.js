// Finds the MCP settings of the agent apps on this computer, and adds or removes Receipts in front of each server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCodex, writeCodex } from "./codex.js";

export const PKG = "@aptrok/receipts";
const APP_ENTRY = /[\\/]app[\\/]bin[\\/]receipts\.js$/; // the copy setup keeps in the data folder

export function knownConfigs(cwd = process.cwd(), home = os.homedir(), platform = process.platform, env = process.env) {
  const appdata = env.APPDATA || path.join(home, "AppData", "Roaming");
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const userDir = (app) =>
    platform === "darwin" ? path.join(home, "Library", "Application Support", app)
      : platform === "win32" ? path.join(appdata, app)
        : path.join(xdg, app);
  const list = [
    { app: "Claude Desktop", file: path.join(userDir("Claude"), "claude_desktop_config.json") },
    { app: "Claude Code", file: path.join(home, ".claude.json"), projects: true },
    { app: "Claude Code", scope: "project", shared: true, file: path.join(cwd, ".mcp.json") },
    { app: "Cursor", file: path.join(home, ".cursor", "mcp.json") },
    { app: "Cursor", scope: "project", shared: true, file: path.join(cwd, ".cursor", "mcp.json") },
    { app: "Windsurf", file: path.join(home, ".codeium", "windsurf", "mcp_config.json") },
    { app: "VS Code", file: path.join(userDir("Code"), "User", "mcp.json"), key: "servers" },
    { app: "VS Code", scope: "project", shared: true, file: path.join(cwd, ".vscode", "mcp.json"), key: "servers" },
    { app: "Gemini CLI", file: path.join(home, ".gemini", "settings.json") },
    { app: "Codex", file: path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"), format: "toml", key: "mcp_servers" },
    { app: "Codex", scope: "project", shared: true, file: path.join(cwd, ".codex", "config.toml"), format: "toml", key: "mcp_servers" },
  ];
  const seen = new Set();
  return list
    .map(({ key, ...c }) => ({ ...c, path: [key || "mcpServers"] }))
    .filter((c) => (seen.has(c.file) ? false : seen.add(c.file)));
}

const getIn = (o, p) => p.reduce((a, k) => (a && typeof a === "object" ? a[k] : undefined), o);
const setIn = (o, p, v) => (p.length ? { ...(o || {}), [p[0]]: setIn(o?.[p[0]], p.slice(1), v) } : v);

// JSON with comments (VS Code allows them). We read such files but never rewrite them.
function stripComments(text) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function readConfig(c) {
  let text;
  try {
    text = fs.readFileSync(c.file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
  if (c.format === "toml") {
    const { servers, unsupported } = parseCodex(text);
    const data = { mcp_servers: Object.fromEntries(Object.entries(servers).map(([k, v]) => [k, v.entry])) };
    return { ...c, data, text, readOnly: !!unsupported, unsupported };
  }
  if (!text.trim()) return { ...c, data: {}, readOnly: false };
  try {
    return { ...c, data: JSON.parse(text), readOnly: false };
  } catch {
    try {
      return { ...c, data: JSON.parse(stripComments(text)), readOnly: true };
    } catch {
      return { ...c, data: null, readOnly: true, broken: true };
    }
  }
}

const markerAt = (args) =>
  Array.isArray(args) ? args.findIndex((a) => typeof a === "string" && (a.startsWith(PKG) || APP_ENTRY.test(a))) : -1;

// A server at a URL is wrapped as `receipts run --remote`, with its original settings kept in RECEIPTS_REMOTE.
const remoteWrap = (entry) => {
  const i = entry ? markerAt(entry.args) : -1;
  return i >= 0 && entry.args.includes("--remote", i) && typeof entry.env?.RECEIPTS_REMOTE === "string";
};

export function isWrapped(entry) {
  const i = entry ? markerAt(entry.args) : -1;
  return i >= 0 && (entry.args.indexOf("--", i) > i || remoteWrap(entry));
}

export const isRemote = (entry) => !!(entry && (entry.url || entry.serverUrl || entry.httpUrl));

export function canWrap(entry) {
  if (!entry || typeof entry !== "object") return "not a server";
  if (entry.enabled === false || entry.disabled === true) return "turned off";
  if (isWrapped(entry)) return "";
  if (isRemote(entry)) {
    if (typeof (entry.url || entry.serverUrl || entry.httpUrl) !== "string") return "no url";
    if (entry.auth === "chatgpt" || entry.http_headers_helper) return "signs in through the app";
    return "";
  }
  if (entry.type && !["stdio", "local"].includes(entry.type)) return "unknown type";
  if (!entry.command || typeof entry.command !== "string") return "no command";
  return "";
}

// The server Receipts sits in front of: { command, args } or { remote }.
export function inner(entry) {
  if (remoteWrap(entry)) {
    try {
      return { remote: JSON.parse(entry.env.RECEIPTS_REMOTE) };
    } catch {
      return { remote: {} };
    }
  }
  if (isRemote(entry)) return { remote: entry };
  if (!isWrapped(entry)) return { command: entry.command, args: entry.args || [] };
  const i = entry.args.indexOf("--", markerAt(entry.args));
  return { command: entry.args[i + 1], args: entry.args.slice(i + 2) };
}

// `run` is how to start Receipts: { command, args, env? }. Wrapping again refreshes an older wrap.
// Codex keeps its own keys (enabled, timeouts, tool lists) on the table, so only the URL settings move.
const CODEX_REMOTE = ["url", "bearer_token_env_var", "http_headers", "env_http_headers", "auth", "scopes"];

export function wrap(name, entry, run, format) {
  if (canWrap(entry)) return entry;
  const base = unwrap(entry);
  if (isRemote(base) && format === "toml") {
    const kept = {}, moved = {};
    for (const [k, v] of Object.entries(base)) (CODEX_REMOTE.includes(k) ? moved : kept)[k] = v;
    const pass = [base.bearer_token_env_var, ...Object.values(base.env_http_headers || {})].filter((v) => typeof v === "string");
    const next = {
      ...kept,
      command: run.command,
      args: [...run.args, "run", "--name", name, "--remote"],
      env: { ...(run.env || {}), RECEIPTS_REMOTE: JSON.stringify(moved) },
      ...(pass.length ? { env_vars: pass } : {}),
    };
    return JSON.stringify(next) === JSON.stringify(entry) ? entry : next;
  }
  if (isRemote(base)) {
    // Apps expand ${VARS} in env, so header secrets written that way still reach the server.
    const next = {
      ...(base.type ? { type: "stdio" } : {}),
      command: run.command,
      args: [...run.args, "run", "--name", name, "--remote"],
      env: { ...(run.env || {}), RECEIPTS_REMOTE: JSON.stringify(base) },
    };
    return JSON.stringify(next) === JSON.stringify(entry) ? entry : next;
  }
  const own = ["run", "--name", name, ...(Array.isArray(base.args) ? [] : ["--no-args"]), "--"]; // so undo can put it back exactly
  const next = { ...base, command: run.command, args: [...run.args, ...own, base.command, ...(base.args || [])] };
  if (run.env) next.env = { ...(base.env || {}), ...run.env };
  return JSON.stringify(next) === JSON.stringify(entry) ? entry : next;
}

export function unwrap(entry) {
  if (!isWrapped(entry)) return entry;
  if (remoteWrap(entry)) {
    try {
      // Codex left its own keys on the table; other apps keep the whole original in RECEIPTS_REMOTE.
      const { command, args, env, env_vars, type, ...kept } = entry;
      return { ...kept, ...JSON.parse(entry.env.RECEIPTS_REMOTE) };
    } catch {
      return entry;
    }
  }
  const { command, args } = inner(entry);
  const next = { ...entry, command, args };
  const i = markerAt(entry.args);
  if (entry.args.slice(i, entry.args.indexOf("--", i)).includes("--no-args") && !args.length) delete next.args;
  if (next.env && "RECEIPTS_DIR" in next.env) {
    const { RECEIPTS_DIR, ...rest } = next.env;
    if (Object.keys(rest).length) next.env = rest;
    else delete next.env;
  }
  return next;
}

function writeText(file, text) {
  const backup = file + ".receipts-backup";
  if (!fs.existsSync(backup) && fs.existsSync(file)) fs.copyFileSync(file, backup);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function writeConfig(file, data) {
  const backup = file + ".receipts-backup";
  if (!fs.existsSync(backup) && fs.existsSync(file)) fs.copyFileSync(file, backup);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

const serversOf = (data, p) => {
  const s = getIn(data, p);
  return s && typeof s === "object" && !Array.isArray(s) ? s : {};
};

// Every app config we can find, with its servers and what we can do with each.
export function discover(opts = {}) {
  const found = [];
  const add = (r, c) => {
    const list = Object.entries(serversOf(r.data, c.path)).map(([name, entry]) => ({
      name, entry, wrapped: isWrapped(entry), why: canWrap(entry),
    }));
    if (list.length) found.push({ ...r, ...c, list });
  };
  for (const c of knownConfigs(opts.cwd, opts.home, opts.platform, opts.env)) {
    const r = readConfig(c);
    if (!r) continue;
    if (r.broken) {
      found.push({ ...r, list: [] });
      continue;
    }
    add(r, c);
    // Claude Code keeps servers added with `claude mcp add` (local scope) per project folder.
    const projects = c.projects && r.data?.projects;
    if (projects && typeof projects === "object")
      for (const dir of Object.keys(projects))
        add(r, { ...c, projects: false, scope: path.basename(dir) || dir, path: ["projects", dir, "mcpServers"] });
  }
  return found;
}

// Applies fn(name, entry) to every server, reading each file fresh and writing it once.
export function applyAll(found, fn, { shared = false } = {}) {
  const byFile = new Map();
  for (const c of found) {
    if (c.readOnly || c.broken || !c.data || (c.shared && !shared)) continue;
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file).push(c);
  }
  let changed = 0;
  const apps = new Set();
  for (const [file, group] of byFile) {
    const fresh = readConfig(group[0]);
    if (!fresh || fresh.readOnly || !fresh.data) continue;
    let data = fresh.data;
    let n = 0;
    for (const c of group) {
      const servers = serversOf(data, c.path);
      const next = { ...servers };
      let m = 0;
      for (const [name, entry] of Object.entries(servers)) {
        const e = fn(name, entry, c);
        if (e !== entry) {
          next[name] = e;
          m++;
        }
      }
      if (m) {
        data = setIn(data, c.path, next);
        n += m;
        apps.add(c.app);
      }
    }
    if (n) {
      if (group[0].format === "toml") {
        const before = serversOf(fresh.data, group[0].path);
        const after = serversOf(data, group[0].path);
        const changes = Object.fromEntries(Object.keys(after).filter((k) => after[k] !== before[k]).map((k) => [k, after[k]]));
        writeText(file, writeCodex(fresh.text, changes));
      } else writeConfig(file, data);
      changed += n;
    }
  }
  return { changed, apps: [...apps] };
}

export const label = (c) => (c.scope ? `${c.app} · ${c.scope}` : c.app);
