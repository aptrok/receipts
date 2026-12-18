// A tool server at a URL, for tests: Streamable HTTP or the older HTTP+SSE, optionally behind
// an OAuth sign-in (discovery, client registration, PKCE, refresh), all in memory.
import http from "node:http";
import { createHash } from "node:crypto";

const tools = [
  { name: "create_refund", description: "Refund a payment", inputSchema: { type: "object" } },
  { name: "get_balance", description: "Read the balance", inputSchema: { type: "object" } },
];

export function startFakeHttp({ oauth = false, legacy = false, sseAnswers = false } = {}) {
  const state = { calls: 0, tokens: new Set(), refresh: new Set(), codes: new Map(), sessions: new Set(), deleted: 0, seenAuth: [] };
  let base = "";
  const streams = new Map(); // legacy: sid -> res

  const answer = (m) => {
    if (m.method === "initialize")
      return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1" } } };
    if (m.method === "tools/list") return { jsonrpc: "2.0", id: m.id, result: { tools } };
    if (m.method === "tools/call") {
      state.calls++;
      const args = m.params?.arguments || {};
      const body = { object: "refund", id: `re_${state.calls}`, amount: args.amount ?? 1000, currency: "usd", status: "succeeded", call: state.calls };
      return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(body) }] } };
    }
    if (m.id != null) return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } };
    return null;
  };

  const readBody = (req) => new Promise((r) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => r(b));
  });
  const json = (res, code, obj, headers = {}) => {
    res.writeHead(code, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(obj));
  };
  const authorized = (req) => {
    if (!oauth) return true;
    const h = req.headers.authorization || "";
    state.seenAuth.push(h);
    return h.startsWith("Bearer ") && state.tokens.has(h.slice(7));
  };
  const refuse = (res) =>
    json(res, 401, { error: "invalid_token" }, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, base);
    // ---- OAuth ----
    if (u.pathname === "/.well-known/oauth-protected-resource/mcp")
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (u.pathname === "/.well-known/oauth-authorization-server")
      return json(res, 200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` });
    if (u.pathname === "/register" && req.method === "POST") {
      const b = JSON.parse(await readBody(req));
      return json(res, 201, { client_id: "client-1", redirect_uris: b.redirect_uris, token_endpoint_auth_method: "none" });
    }
    if (u.pathname === "/authorize") {
      const code = "code-" + Math.random().toString(36).slice(2);
      state.codes.set(code, { challenge: u.searchParams.get("code_challenge"), resource: u.searchParams.get("resource") });
      const back = new URL(u.searchParams.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", u.searchParams.get("state"));
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const p = new URLSearchParams(await readBody(req));
      if (p.get("grant_type") === "authorization_code") {
        const c = state.codes.get(p.get("code"));
        const ok = c && createHash("sha256").update(p.get("code_verifier") || "").digest("base64url") === c.challenge;
        if (!ok) return json(res, 400, { error: "invalid_grant" });
        state.codes.delete(p.get("code"));
        state.lastResource = c.resource;
      } else if (p.get("grant_type") === "refresh_token") {
        if (!state.refresh.has(p.get("refresh_token"))) return json(res, 400, { error: "invalid_grant" });
      } else return json(res, 400, { error: "unsupported_grant_type" });
      const access = "tok-" + Math.random().toString(36).slice(2);
      const refresh = "ref-" + Math.random().toString(36).slice(2);
      state.tokens.add(access);
      state.refresh.add(refresh);
      return json(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
    }

    // ---- the older HTTP+SSE transport ----
    if (legacy) {
      if (u.pathname === "/mcp" && req.method === "POST") return json(res, 405, { error: "use /sse" });
      if ((u.pathname === "/mcp" || u.pathname === "/sse") && req.method === "GET") {
        if (!authorized(req)) return refuse(res);
        const sid = String(streams.size + 1);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`event: endpoint\ndata: /messages?sid=${sid}\n\n`);
        streams.set(sid, res);
        return;
      }
      if (u.pathname === "/messages" && req.method === "POST") {
        if (!authorized(req)) return refuse(res);
        const m = JSON.parse(await readBody(req));
        res.writeHead(202).end();
        const a = answer(m);
        if (a) streams.get(u.searchParams.get("sid"))?.write(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
        return;
      }
    }

    // ---- Streamable HTTP ----
    if (u.pathname === "/mcp") {
      if (!authorized(req)) return refuse(res);
      if (req.method === "GET") return json(res, 405, { error: "no stream" });
      if (req.method === "DELETE") {
        state.deleted++;
        return res.writeHead(200).end();
      }
      const m = JSON.parse(await readBody(req));
      const headers = {};
      if (m.method === "initialize") {
        const sid = "s-" + Math.random().toString(36).slice(2);
        state.sessions.add(sid);
        headers["Mcp-Session-Id"] = sid;
      } else if (!state.sessions.has(req.headers["mcp-session-id"])) return json(res, 404, { error: "unknown session" });
      const a = answer(m);
      if (!a) return res.writeHead(202, headers).end();
      if (sseAnswers && m.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "text/event-stream", ...headers });
        res.write(`: keep-alive\n\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\r\n\r\n`);
        res.end(`id: 1\ndata: ${JSON.stringify(a)}\n\n`);
        return;
      }
      return json(res, 200, a, headers);
    }
    res.writeHead(404).end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        url: `${base}/mcp`,
        base,
        state,
        expireTokens: () => state.tokens.clear(),
        close: () => {
          for (const s of streams.values()) s.end();
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}
