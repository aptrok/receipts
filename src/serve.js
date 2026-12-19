// `receipts serve`: Receipts as a web server you run yourself, for agents that run in the cloud.
// Each tool server in the config gets its own address, /mcp/<name>, speaking MCP's Streamable
// HTTP. Agents connect there instead of to the tool server; Receipts records every change and
// stops exact repeats, across every agent and session that uses it. The page is at /.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createTap } from "./tap.js";
import { stdioUpstream, httpUpstream } from "./upstream.js";
import { remoteFrom } from "./proxy.js";
import { authFor } from "./oauth.js";
import { viewerHandler } from "./viewer.js";
import * as store from "./store.js";
import { toEvents, CLIENTS } from "./hooks.js";

const MAX_BODY = 4 * 1024 * 1024;
const IDLE_MS = 30 * 60 * 1000;

export function loadServeConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const servers = raw.servers || raw.mcpServers || {};
  const out = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`"${name}": use letters, digits, dots, dashes or underscores in server names`);
    if (!entry || (!entry.command && !(entry.url || entry.httpUrl || entry.serverUrl)))
      throw new Error(`"${name}" needs a command, or a url`);
    out[name] = entry;
  }
  return { servers: out, windowMs: raw.window ? Number(raw.window) * 60000 : undefined };
}

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (d) => {
      size += d.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createServeHandler({ servers, token, windowMs = 10 * 60 * 1000, log = () => {} }) {
  const sessions = new Map(); // id -> session
  const page = viewerHandler({ local: false });
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const proxiedNames = new Set(Object.keys(servers).map(norm));

  // POST /hook/<app>: a cloud session's hook report (see cloudHookCommand in hooks.js).
  async function hook(req, res, app) {
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    let input;
    try {
      input = JSON.parse(await readBody(req));
    } catch (e) {
      return res.writeHead(e.status || 400, { "Content-Type": "text/plain" }).end("Receipts: send the hook's JSON report.");
    }
    for (const e of toEvents(app, input, proxiedNames)) store.append(e.client ? { ...e, client: `${e.client} (cloud)` } : e);
    res.writeHead(204).end();
  }

  function openSession(name) {
    const entry = servers[name];
    const tap = createTap({ name, windowMs, via: "server" });
    let upstream;
    if (entry.command) {
      upstream = stdioUpstream({
        command: entry.command,
        args: entry.args || [],
        env: { ...process.env, ...(entry.env || {}) },
        cwd: entry.cwd,
        stderr: "inherit",
      });
    } else {
      const r = remoteFrom(entry);
      const hasAuth = Object.keys(r.headers).some((h) => h.toLowerCase() === "authorization");
      upstream = httpUpstream({ ...r, auth: hasAuth ? undefined : authFor(r.url, { interactive: false }) });
    }
    const s = {
      id: randomBytes(16).toString("hex"),
      name,
      tap,
      upstream,
      waiting: new Map(), // request id -> the response stream waiting for it
      streams: new Set(), // open POST streams, newest last
      listener: null, // the GET stream for messages the server starts
      alive: true,
      touched: Date.now(),
    };
    upstream.onMessage((msg) => {
      if (msg === undefined) return;
      tap.fromServer(msg);
      deliver(s, msg);
    });
    upstream.onError((e) => log(`${name}: ${e.message}`));
    upstream.onClose(() => {
      s.alive = false;
      for (const res of s.streams) res.end();
      s.listener?.end();
      sessions.delete(s.id);
    });
    sessions.set(s.id, s);
    return s;
  }

  const sse = (res, msg) => res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);

  // An answer goes to the POST that asked for it; anything else to the GET stream, or the newest POST.
  function deliver(s, msg) {
    const list = Array.isArray(msg) ? msg : [msg];
    for (const m of list) {
      const target = m && m.id != null && !m.method ? s.waiting.get(`${typeof m.id}:${m.id}`) : null;
      if (target) {
        s.waiting.delete(`${typeof m.id}:${m.id}`);
        target.send(m);
      } else if (s.listener) sse(s.listener, m);
      else {
        const last = [...s.streams].pop();
        if (last) sse(last, m);
      }
    }
  }

  function closeSession(s) {
    sessions.delete(s.id);
    s.alive = false;
    s.upstream.close();
  }

  const timer = setInterval(() => {
    for (const s of sessions.values()) if (Date.now() - s.touched > IDLE_MS) closeSession(s);
  }, 60000);
  timer.unref();

  function authorized(req, url) {
    if (!token) return true;
    const h = req.headers.authorization || "";
    const given = h.startsWith("Bearer ") ? h.slice(7) : url.searchParams.get("key") || cookie(req, "receipts_key");
    return !!given && same(given, token);
  }

  async function mcp(req, res, name, url) {
    const json = (code, obj, headers = {}) => {
      res.writeHead(code, { "Content-Type": "application/json", ...headers });
      res.end(obj === undefined ? "" : JSON.stringify(obj));
    };
    const rpcError = (code, message) => json(code, { jsonrpc: "2.0", id: null, error: { code: -32000, message } });
    if (!servers[name]) return rpcError(404, `No server called "${name}" here.`);
    const sid = req.headers["mcp-session-id"];

    if (req.method === "DELETE") {
      const s = sessions.get(sid);
      if (s) closeSession(s);
      return json(s ? 200 : 404, undefined);
    }
    if (req.method === "GET") {
      const s = sessions.get(sid);
      if (!s || s.name !== name) return rpcError(404, "Session not found");
      if (!String(req.headers.accept || "").includes("text/event-stream")) return rpcError(406, "Accept text/event-stream");
      s.listener?.end();
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(": receipts\n\n");
      s.listener = res;
      req.on("close", () => s.listener === res && (s.listener = null));
      return;
    }
    if (req.method !== "POST") return json(405, undefined, { Allow: "GET, POST, DELETE" });

    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch (e) {
      return rpcError(e.status || 400, e.status ? "Message too large" : "Parse error");
    }
    const list = Array.isArray(msg) ? msg : [msg];
    const isInit = list.some((m) => m?.method === "initialize");
    let s;
    if (isInit) {
      if (Array.isArray(msg)) return rpcError(400, "initialize can't be batched");
      s = openSession(name);
    } else {
      s = sessions.get(sid);
      if (!s || s.name !== name || !s.alive) return rpcError(sid ? 404 : 400, sid ? "Session not found" : "Missing Mcp-Session-Id");
    }
    s.touched = Date.now();
    const headers = { "Mcp-Session-Id": s.id };

    const answer = s.tap.fromClient(msg);
    const requests = list.filter((m) => m && m.method && m.id != null);
    if (!requests.length) {
      s.upstream.send(msg);
      return json(202, undefined, headers);
    }
    // Answer with an event stream when the app accepts one (so progress can flow), else plain JSON.
    const streaming = String(req.headers.accept || "").includes("text/event-stream");
    const pending = new Set(requests.map((m) => `${typeof m.id}:${m.id}`));
    const collected = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      s.streams.delete(res);
      for (const k of pending) s.waiting.delete(k);
      if (streaming) res.end();
      else json(200, Array.isArray(msg) ? collected : collected[0], headers);
    };
    const target = {
      send(m) {
        pending.delete(`${typeof m.id}:${m.id}`);
        if (streaming) sse(res, m);
        else collected.push(m);
        if (!pending.size) finish();
      },
    };
    if (streaming) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...headers });
      s.streams.add(res);
    }
    req.on("close", () => {
      if (!done) {
        done = true;
        s.streams.delete(res);
        for (const k of pending) s.waiting.delete(k);
      }
    });
    if (answer) return target.send(answer);
    for (const k of pending) s.waiting.set(k, target);
    s.upstream.send(msg);
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname === "/health") return res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      if (!authorized(req, url)) {
        res.writeHead(401, { "Content-Type": "text/plain", "WWW-Authenticate": 'Bearer realm="receipts"' });
        return res.end("Receipts: sign in with the server's key (Authorization: Bearer <key>, or ?key=<key>).");
      }
      const m = /^\/mcp\/([^/]+)\/?$/.exec(url.pathname);
      if (m) return await mcp(req, res, decodeURIComponent(m[1]), url);
      const h = /^\/hook\/([^/]+)\/?$/.exec(url.pathname);
      if (h) {
        if (!(h[1] in CLIENTS)) return res.writeHead(404, { "Content-Type": "text/plain" }).end(`Receipts: use /hook/ followed by one of ${Object.keys(CLIENTS).join(", ")}.`);
        return await hook(req, res, h[1]);
      }
      // Opening the page with ?key= keeps you signed in for a day.
      if (token && url.searchParams.get("key") && req.method === "GET" && url.pathname === "/") {
        const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : "";
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": `receipts_key=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}`,
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      return page(req, res);
    } catch (e) {
      log(e.message);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end();
    }
  };
  handler.sessions = sessions;
  handler.close = () => {
    clearInterval(timer);
    for (const s of sessions.values()) closeSession(s);
  };
  return handler;
}

export function serve({ config, port, host, configGiven = true }) {
  const say = (s) => process.stdout.write(s + "\n");
  let cfg;
  try {
    // No receipts.json and none asked for: record cloud sessions' hooks only.
    cfg = !configGiven && !fs.existsSync(config) ? { servers: {} } : loadServeConfig(config);
  } catch (e) {
    say(`receipts serve: couldn't read ${config}: ${e.message}`);
    say(`  It should look like {"servers": {"stripe": {"command": "npx", "args": ["-y", "@stripe/mcp"]}}}`);
    process.exit(2);
  }
  const token = process.env.RECEIPTS_TOKEN || "";
  const loopback = /^(127\.0\.0\.1|localhost|::1)$/.test(host);
  if (!token && !loopback) {
    say("receipts serve: set RECEIPTS_TOKEN to a long random key before listening beyond this computer.");
    say(`  For example: RECEIPTS_TOKEN=${randomBytes(24).toString("base64url")}`);
    process.exit(2);
  }
  const handler = createServeHandler({ servers: cfg.servers, token, windowMs: cfg.windowMs, log: (m) => process.stderr.write(`receipts: ${m}\n`) });
  const server = http.createServer(handler);
  server.listen(port, host, () => {
    const base = `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`;
    const n = Object.keys(cfg.servers).length;
    say(n ? `Receipts is serving ${n} tool server${n === 1 ? "" : "s"} on ${base}` : `Receipts is running on ${base}, with no tool servers (none in receipts.json)`);
    for (const name of Object.keys(cfg.servers)) say(`  ${name}  ${base}/mcp/${name}`);
    say(`  cloud sessions' hooks  ${base}/hook/claude-code`);
    say(`  page  ${base}/`);
    say(`Receipts are kept in ${store.dir()}${token ? "" : ". No key set: only this computer can connect."}`);
  });
  const stop = () => {
    handler.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return server;
}

export const defaultConfig = () => process.env.RECEIPTS_CONFIG || path.resolve("receipts.json");
