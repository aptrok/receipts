// The tool server end of a connection: a local process (stdio), or a server at a URL
// (MCP's Streamable HTTP, falling back to the older HTTP+SSE transport).
// Both give the same small interface: send(message or raw line), onMessage(fn), onClose(fn), close().
import { spawn } from "node:child_process";

export function spawnServer(command, args, options = {}) {
  const base = { stdio: ["pipe", "pipe", options.stderr || "inherit"], env: options.env || process.env, cwd: options.cwd };
  if (process.platform !== "win32") return spawn(command, args, base);
  // Windows needs a shell to find npx, uvx and friends; quote every argument ourselves.
  const q = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`);
  const line = [command, ...args].map(q).join(" ");
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...base, windowsVerbatimArguments: true });
}

export function lines(stream, onLine) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  stream.on("end", () => {
    if (buf.trim()) onLine(buf);
    buf = "";
  });
}

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

function emitter() {
  const fns = { message: [], close: [], error: [] };
  return {
    on: (ev, fn) => fns[ev].push(fn),
    emit: (ev, ...a) => fns[ev].forEach((f) => f(...a)),
  };
}

// ---------- a local process ----------

export function stdioUpstream({ command, args = [], env, cwd, stderr = "inherit" }) {
  const ev = emitter();
  const child = spawnServer(command, args, { env: env || process.env, cwd, stderr });
  let closed = false;
  const close = (code) => {
    if (closed) return;
    closed = true;
    ev.emit("close", code);
  };
  lines(child.stdout, (line) => ev.emit("message", parse(line), line));
  child.stdin.on("error", () => {});
  child.on("error", (err) => {
    ev.emit("error", err);
    close(127);
  });
  child.on("exit", (code, signal) => close(code ?? (signal ? 1 : 0)));
  return {
    kind: "stdio",
    child,
    send(m) {
      if (child.stdin.writable) child.stdin.write((typeof m === "string" ? m : JSON.stringify(m)) + "\n");
    },
    onMessage: (fn) => ev.on("message", fn),
    onClose: (fn) => ev.on("close", fn),
    onError: (fn) => ev.on("error", fn),
    end: () => child.stdin.end(),
    close(signal = "SIGTERM") {
      try {
        child.stdin.end();
        child.kill(signal);
      } catch {}
    },
  };
}

// ---------- server-sent events ----------

export async function readEvents(body, onEvent) {
  const decoder = new TextDecoder();
  let buf = "", data = [], event = "", id;
  const dispatch = () => {
    if (data.length) onEvent({ event: event || "message", data: data.join("\n"), id });
    data = [];
    event = "";
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r\n|\n|\r/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(buf[i] === "\r" && buf[i + 1] === "\n" ? i + 2 : i + 1);
      if (line === "") dispatch();
      else if (line.startsWith(":")) continue;
      else {
        const c = line.indexOf(":");
        const field = c < 0 ? line : line.slice(0, c);
        const value = c < 0 ? "" : line.slice(c + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
        else if (field === "id") id = value;
      }
    }
  }
  dispatch();
}

// ---------- a server at a URL ----------

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const requestIds = (msg) =>
  (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.method && m.id != null).map((m) => m.id);

const short = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// auth: { header(): Promise<string|undefined>, unauthorized(wwwAuthenticate): Promise<boolean> }
// transport: "auto" tries Streamable HTTP and falls back to HTTP+SSE; "http" or "sse" picks one.
export function httpUpstream({ url, headers = {}, transport = "auto", auth, fetchImpl = globalThis.fetch }) {
  const ev = emitter();
  let mode = transport === "sse" ? "sse" : "http";
  let session, protocol, closed = false, ready = null;
  let sseEndpoint = null, sseAbort = null, getAbort = null;

  const emit = (m) => {
    if (m === undefined) return;
    ev.emit("message", m, JSON.stringify(m));
  };
  const failRequests = (msg, err) => {
    for (const id of requestIds(msg))
      emit({ jsonrpc: "2.0", id, error: { code: -32000, message: `Receipts couldn't reach ${short(url)}: ${err.message}` } });
  };

  async function headersFor(extra = {}) {
    const h = { ...headers, ...extra };
    const a = auth && (await auth.header());
    if (a) h.Authorization = a;
    if (session) h["Mcp-Session-Id"] = session;
    if (protocol) h["MCP-Protocol-Version"] = protocol;
    return h;
  }

  // Sends with the current token, and once more after signing in again if the server says 401.
  async function authed(target, init) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(target, { ...init, headers: await headersFor(init.headers) });
      if (res.status === 401 && attempt === 0 && auth && (await auth.unauthorized(res.headers.get("www-authenticate")))) {
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      return res;
    }
  }

  async function handleResponse(res) {
    const type = res.headers.get("content-type") || "";
    if (type.includes("text/event-stream")) {
      await readEvents(res.body, (e) => {
        if (e.event === "message") emit(parse(e.data));
      });
    } else if (type.includes("json")) {
      const text = await res.text();
      if (text.trim()) emit(parse(text));
    } else await res.body?.cancel?.().catch(() => {});
  }

  // Streamable HTTP: one POST per message; answers come back in the response.
  async function postHttp(msg) {
    const res = await authed(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(msg),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) session = sid;
    if (res.status === 202 || res.status === 204) return;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HttpError(res.status, `${res.status} ${res.statusText || ""}`.trim() + (text ? `: ${text.slice(0, 200)}` : ""));
    }
    await handleResponse(res);
  }

  // Messages the server starts itself (Streamable HTTP), on a GET stream it may or may not offer.
  async function listen(tries = 0) {
    if (closed || mode !== "http" || !session) return;
    getAbort = new AbortController();
    try {
      const res = await authed(url, { method: "GET", headers: { Accept: "text/event-stream" }, signal: getAbort.signal });
      if (!res.ok || !(res.headers.get("content-type") || "").includes("text/event-stream")) {
        await res.body?.cancel?.().catch(() => {});
        return;
      }
      await readEvents(res.body, (e) => e.event === "message" && emit(parse(e.data)));
      tries = 0;
    } catch {}
    if (!closed && tries < 5) setTimeout(() => listen(tries + 1), 1000 * (tries + 1));
  }

  // The older HTTP+SSE transport: a GET stream that first names where to POST.
  function openSse() {
    return new Promise((resolve, reject) => {
      sseAbort = new AbortController();
      authed(url, { method: "GET", headers: { Accept: "text/event-stream" }, signal: sseAbort.signal })
        .then(async (res) => {
          if (!res.ok) throw new HttpError(res.status, `${res.status} ${res.statusText || ""}`.trim());
          await readEvents(res.body, (e) => {
            if (e.event === "endpoint") {
              sseEndpoint = new URL(e.data.trim(), url).toString();
              resolve();
            } else if (e.event === "message") emit(parse(e.data));
          });
          if (!sseEndpoint) throw new Error("the server closed the stream before saying where to send messages");
          if (!closed) {
            closed = true;
            ev.emit("close", 0);
          }
        })
        .catch((err) => {
          if (!sseEndpoint) reject(err);
          else if (!closed && err.name !== "AbortError") {
            closed = true;
            ev.emit("close", 1);
          }
        });
    });
  }

  async function postSse(msg) {
    const res = await authed(sseEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg),
    });
    if (!res.ok) throw new HttpError(res.status, `${res.status} ${res.statusText || ""}`.trim());
    await res.body?.cancel?.().catch(() => {});
  }

  async function deliver(msg) {
    if (mode === "sse") {
      if (!sseEndpoint) await openSse();
      return postSse(msg);
    }
    return postHttp(msg);
  }

  async function first(msg) {
    try {
      await deliver(msg);
    } catch (err) {
      // An older server answers the Streamable HTTP POST with 400, 404 or 405: try HTTP+SSE.
      if (transport === "auto" && mode === "http" && err.status && [400, 404, 405].includes(err.status)) {
        mode = "sse";
        await deliver(msg);
      } else throw err;
    }
  }

  return {
    kind: "http",
    get transport() {
      return mode;
    },
    send(m) {
      const msg = typeof m === "string" ? parse(m) : m;
      if (msg === undefined || closed) return;
      const isInit = !Array.isArray(msg) && msg.method === "initialize";
      const run = async () => {
        if (isInit) {
          await first(msg);
          return;
        }
        await deliver(msg);
      };
      const p = (ready && !isInit ? ready.then(run, run) : run()).catch((err) => failRequests(msg, err));
      if (isInit) {
        ready = p;
        // The protocol version the server chose goes on every later request.
        const off = (answer) => {
          if (answer && answer.id === msg.id && answer.result?.protocolVersion) protocol = answer.result.protocolVersion;
        };
        ev.on("message", off);
      }
      if (!Array.isArray(msg) && msg.method === "notifications/initialized") p.then(() => listen());
    },
    onMessage: (fn) => ev.on("message", fn),
    onClose: (fn) => ev.on("close", fn),
    onError: (fn) => ev.on("error", fn),
    end() {
      this.close();
    },
    // Ends the session politely (Streamable HTTP asks for a DELETE); resolves once that's sent or after 1s.
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      getAbort?.abort();
      sseAbort?.abort();
      const bye = session && mode === "http"
        ? headersFor().then((h) => fetchImpl(url, { method: "DELETE", headers: h, signal: AbortSignal.timeout(1000) }).then((r) => r.body?.cancel?.(), () => {}), () => {})
        : Promise.resolve();
      ev.emit("close", 0);
      return bye.catch(() => {});
    },
  };
}
