// Connects to a tool server just long enough to ask what tools it has, then stops.
import { stdioUpstream, httpUpstream } from "./upstream.js";
import { classify } from "./classify.js";
import { remoteFrom } from "./proxy.js";
import { authFor } from "./oauth.js";

function ask(server, timeoutMs) {
  return new Promise((resolve, reject) => {
    const tools = [];
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      err ? reject(err) : resolve(tools.map((t) => classify(t.name, t.annotations, t)));
    };
    const timer = setTimeout(() => finish(new Error("no answer in time")), timeoutMs);
    server.onError(finish);
    server.onClose(() => finish(new Error("it stopped before answering")));
    server.onMessage((m) => {
      if (!m || typeof m !== "object") return;
      if (m.id === 1) {
        if (m.error) return finish(new Error(m.error.message || "it refused to start"));
        server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        server.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      } else if (typeof m.id === "number" && m.id >= 2) {
        if (m.error) return finish(new Error(m.error.message || "it wouldn't list its tools"));
        tools.push(...(m.result?.tools || []));
        if (m.result?.nextCursor && m.id < 20)
          server.send({ jsonrpc: "2.0", id: m.id + 1, method: "tools/list", params: { cursor: m.result.nextCursor } });
        else finish();
      }
    });
    server.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "receipts-scan", version: "0" } },
    });
  });
}

// { command, args, env } for a local server, or { remote } for one at a URL (never signs in here).
export function listTools({ command, args = [], env = {}, cwd, remote }, timeoutMs = 20000) {
  let server;
  try {
    if (remote) {
      const r = remoteFrom(remote);
      server = httpUpstream({ ...r, auth: authFor(r.url, { interactive: false }) });
    } else server = stdioUpstream({ command, args, cwd, env: { ...process.env, ...env }, stderr: "ignore" });
  } catch (e) {
    return Promise.reject(e);
  }
  return ask(server, timeoutMs);
}
