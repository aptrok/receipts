// Sign-in for tool servers at a URL that use OAuth (the MCP authorization spec): find the
// authorization server, register Receipts as a client, sign in once in the browser, then keep
// the token fresh. Tokens stay in the Receipts folder on this computer, readable only by you.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as store from "./store.js";

const authDir = () => path.join(store.dir(), "auth");
const fileFor = (serverUrl) => path.join(authDir(), createHash("sha256").update(serverUrl).digest("hex").slice(0, 24) + ".json");

export function loadAuth(serverUrl) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(serverUrl), "utf8"));
  } catch {
    return null;
  }
}

function saveAuth(serverUrl, data) {
  fs.mkdirSync(authDir(), { recursive: true, mode: 0o700 });
  const file = fileFor(serverUrl);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...data, serverUrl }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function forget(serverUrl) {
  fs.rmSync(fileFor(serverUrl), { force: true });
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function parseWwwAuthenticate(h) {
  const out = {};
  if (!h) return out;
  for (const m of String(h).matchAll(/([a-zA-Z_]+)="([^"]*)"|([a-zA-Z_]+)=([^\s,]+)/g)) out[m[1] || m[3]] = m[2] ?? m[4];
  return out;
}

async function getJson(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { headers: { Accept: "application/json", "MCP-Protocol-Version": "2025-06-18" } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Where to sign in, per the spec's discovery rules (with the 2025-03-26 fallbacks).
export async function discover(serverUrl, wwwAuth, fetchImpl = globalThis.fetch) {
  const u = new URL(serverUrl);
  const hints = parseWwwAuthenticate(wwwAuth);
  const path_ = u.pathname.replace(/\/$/, "");
  let resource = null;
  for (const candidate of [
    hints.resource_metadata,
    path_ && `${u.origin}/.well-known/oauth-protected-resource${path_}`,
    `${u.origin}/.well-known/oauth-protected-resource`,
  ].filter(Boolean)) {
    resource = await getJson(candidate, fetchImpl);
    if (resource) break;
  }
  const issuer = resource?.authorization_servers?.[0] || u.origin;
  const iu = new URL(issuer);
  const ip = iu.pathname.replace(/\/$/, "");
  let meta = null;
  for (const candidate of ip
    ? [
      `${iu.origin}/.well-known/oauth-authorization-server${ip}`,
      `${iu.origin}/.well-known/openid-configuration${ip}`,
      `${iu.origin}${ip}/.well-known/openid-configuration`,
    ]
    : [`${iu.origin}/.well-known/oauth-authorization-server`, `${iu.origin}/.well-known/openid-configuration`]) {
    meta = await getJson(candidate, fetchImpl);
    if (meta) break;
  }
  meta = meta || {
    authorization_endpoint: `${iu.origin}/authorize`,
    token_endpoint: `${iu.origin}/token`,
    registration_endpoint: `${iu.origin}/register`,
  };
  return {
    resource: resource?.resource || serverUrl,
    scope: hints.scope || (resource?.scopes_supported || []).join(" ") || undefined,
    meta,
  };
}

async function postForm(url, params, client, fetchImpl) {
  const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  const body = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null)));
  if (client.client_secret && client.token_endpoint_auth_method === "client_secret_basic")
    headers.Authorization = "Basic " + Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64");
  else {
    body.set("client_id", client.client_id);
    if (client.client_secret) body.set("client_secret", client.client_secret);
  }
  const res = await fetchImpl(url, { method: "POST", headers, body: body.toString() });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok || !json.access_token) throw new Error(json.error_description || json.error || `sign-in failed (${res.status})`);
  return json;
}

const tokensFrom = (t, old = {}) => ({
  access_token: t.access_token,
  token_type: t.token_type || "Bearer",
  refresh_token: t.refresh_token || old.refresh_token,
  expires_at: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : undefined,
});

export function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

const PAGE = (msg) =>
  `<!doctype html><meta charset="utf-8"><title>Receipts</title><body style="font:16px system-ui;padding:48px;max-width:520px;margin:auto"><b>Receipts</b><p>${msg}</p></body>`;

// Waits for the browser to come back to 127.0.0.1 with the code.
function callbackServer(port, state, timeoutMs) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname !== "/callback") return res.writeHead(404).end();
      if (u.searchParams.get("state") !== state) {
        res.writeHead(400, { "Content-Type": "text/html" }).end(PAGE("That sign-in link is out of date. Try again."));
        return;
      }
      const err = u.searchParams.get("error");
      res.writeHead(200, { "Content-Type": "text/html" }).end(PAGE(err ? `Sign-in didn't finish: ${err}.` : "Signed in. You can close this tab."));
      finish(err ? new Error(`sign-in didn't finish: ${err}`) : null, u.searchParams.get("code"));
    });
    const timer = setTimeout(() => finish(new Error("no sign-in within 5 minutes")), timeoutMs);
    const finish = (e, code) => {
      clearTimeout(timer);
      server.close();
      e ? reject(e) : resolve(code);
    };
    server.on("error", (e) => finish(e));
    server.listen(port, "127.0.0.1");
  });
}

function listenPort(port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once("error", () => resolve(null));
    s.listen(port, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// Signs in through the browser. `open` is how to show the sign-in page (tests pass their own).
export async function signIn(serverUrl, { wwwAuth, open = openBrowser, log = () => {}, fetchImpl = globalThis.fetch, timeoutMs = 5 * 60 * 1000 } = {}) {
  const found = await discover(serverUrl, wwwAuth, fetchImpl);
  const { meta } = found;
  if (!meta.authorization_endpoint || !meta.token_endpoint) throw new Error("the server didn't say where to sign in");
  const saved = loadAuth(serverUrl) || {};

  // Reuse the port and client from last time, so the redirect address stays the one registered.
  let port = saved.port ? await listenPort(saved.port) : null;
  let client = port && saved.client?.issuer === meta.issuer ? saved.client : null;
  if (!port) port = await listenPort(0);
  const redirect = `http://127.0.0.1:${port}/callback`;
  if (!client || client.redirect_uri !== redirect) {
    if (!meta.registration_endpoint) throw new Error("the server doesn't let new apps register, so Receipts can't sign in to it");
    const res = await fetchImpl(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "Receipts",
        client_uri: "https://aptrok.com/receipts",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const reg = await res.json().catch(() => ({}));
    if (!res.ok || !reg.client_id) throw new Error(reg.error_description || reg.error || `couldn't register Receipts with the server (${res.status})`);
    client = {
      client_id: reg.client_id,
      client_secret: reg.client_secret,
      token_endpoint_auth_method: reg.token_endpoint_auth_method || "none",
      redirect_uri: redirect,
      issuer: meta.issuer,
    };
  }

  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const authUrl = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    state,
    resource: found.resource,
    scope: found.scope,
  }))
    if (v) authUrl.searchParams.set(k, v);

  const waiting = callbackServer(port, state, timeoutMs);
  log(`Sign in to ${new URL(serverUrl).host} in your browser. If it didn't open, go to:\n  ${authUrl}`);
  await new Promise((r) => setTimeout(r, 20));
  open(authUrl.toString());
  const code = await waiting;
  const tokens = await postForm(
    meta.token_endpoint,
    { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, resource: found.resource },
    client,
    fetchImpl,
  );
  saveAuth(serverUrl, { port, client, meta: { token_endpoint: meta.token_endpoint }, resource: found.resource, tokens: tokensFrom(tokens) });
  return tokens.access_token;
}

async function refresh(serverUrl, saved, fetchImpl) {
  const tokens = await postForm(
    saved.meta.token_endpoint,
    { grant_type: "refresh_token", refresh_token: saved.tokens.refresh_token, resource: saved.resource },
    saved.client,
    fetchImpl,
  );
  saveAuth(serverUrl, { ...saved, tokens: tokensFrom(tokens, saved.tokens) });
  return tokens.access_token;
}

// What a connection to a server at a URL uses: the saved token (refreshed when it runs out),
// and a fresh sign-in when the server refuses it and `interactive` allows one.
export function authFor(serverUrl, { interactive = true, log, open, fetchImpl = globalThis.fetch } = {}) {
  let busy = null;
  const once = (fn) => (busy = busy || fn().finally(() => (busy = null)));
  return {
    async header() {
      const saved = loadAuth(serverUrl);
      if (!saved?.tokens?.access_token) return undefined;
      if (saved.tokens.expires_at && saved.tokens.expires_at < Date.now() + 30000 && saved.tokens.refresh_token) {
        try {
          return `Bearer ${await once(() => refresh(serverUrl, saved, fetchImpl))}`;
        } catch {}
      }
      return `Bearer ${saved.tokens.access_token}`;
    },
    async unauthorized(wwwAuth) {
      const saved = loadAuth(serverUrl);
      if (saved?.tokens?.refresh_token) {
        try {
          await once(() => refresh(serverUrl, saved, fetchImpl));
          return true;
        } catch {}
      }
      if (!interactive) return false;
      try {
        await once(() => signIn(serverUrl, { wwwAuth, log, open, fetchImpl }));
        return true;
      } catch (e) {
        log?.(`Couldn't sign in to ${new URL(serverUrl).host}: ${e.message}`);
        return false;
      }
    },
  };
}

// Whether a server at a URL wants a sign-in before it will talk: 401 to an initialize.
export async function needsSignIn(url, headers = {}, fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "receipts-scan", version: "0" } },
      }),
    });
    await res.body?.cancel?.().catch(() => {});
    return res.status === 401 ? { wwwAuth: res.headers.get("www-authenticate") } : null;
  } catch {
    return null;
  }
}
