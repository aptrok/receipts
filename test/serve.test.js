import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { BIN, FAKE, tmp, text, readJsonl } from "./helpers.js";
import { startFakeHttp } from "./fixtures/fake-http-server.js";

const KEY = "test-key-0123456789abcdef";

async function startServe(t, servers) {
  const dir = tmp();
  process.env.RECEIPTS_DIR = dir;
  const { createServeHandler } = await import("../src/serve.js");
  const handler = createServeHandler({ servers, token: KEY });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    handler.close();
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, dir, handler };
}

// An MCP client over HTTP: Receipts' own, the way a cloud agent would connect.
async function client(url, headers = { Authorization: `Bearer ${KEY}` }) {
  const { httpUpstream } = await import("../src/upstream.js");
  const up = httpUpstream({ url, headers, transport: "http" });
  const waiting = new Map();
  let id = 0;
  up.onMessage((m) => {
    if (m && m.id != null && waiting.has(m.id)) {
      waiting.get(m.id)(m);
      waiting.delete(m.id);
    }
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 8000);
      waiting.set(n, (m) => (clearTimeout(timer), resolve(m)));
      up.send({ jsonrpc: "2.0", id: n, method, params });
    });
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } });
  up.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { init, request, call: (name, args) => request("tools/call", { name, arguments: args }), close: () => up.close() };
}

const served = (m) => JSON.parse(text(m)).call;

test("needs the key, from a header or the URL", async (t) => {
  const { base } = await startServe(t, { pay: { command: process.execPath, args: [FAKE] } });
  assert.equal((await fetch(`${base}/mcp/pay`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/`)).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const c = await client(`${base}/mcp/pay?key=${KEY}`, {});
  assert.equal(c.init.result.serverInfo.name, "fake");
  await c.close();
});

test("serves a local tool server, and stops a repeat that comes from a different session", async (t) => {
  const { base, dir, handler } = await startServe(t, { pay: { command: process.execPath, args: [FAKE] } });
  const a = await client(`${base}/mcp/pay`);
  assert.equal((await a.request("tools/list")).result.tools.length, 4);
  assert.equal(served(await a.call("create_refund", { payment_intent: "pi_1", amount: 900 })), 1);

  const b = await client(`${base}/mcp/pay`); // another agent, another session, another process
  const again = await b.call("create_refund", { payment_intent: "pi_1", amount: 900 });
  assert.match(text(again), /Receipts stopped this call/);
  assert.equal(handler.sessions.size, 2);
  await a.close();
  await b.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(handler.sessions.size, 0, "closing a session stops its server");

  const evs = readJsonl(dir);
  assert.ok(evs.some((e) => e.phase === "blocked" && e.via === "server"));
  assert.equal(evs.find((e) => e.phase === "start").client, "Claude");
});

test("serves a tool server at a URL", async (t) => {
  const upstream = await startFakeHttp();
  t.after(() => upstream.close());
  const { base } = await startServe(t, { remote: { url: upstream.url } });
  const c = await client(`${base}/mcp/remote`);
  assert.equal(c.init.result.serverInfo.name, "fake-http");
  assert.equal(served(await c.call("create_refund", { payment_intent: "pi_2" })), 1);
  assert.match(text(await c.call("create_refund", { payment_intent: "pi_2" })), /Receipts stopped/);
  assert.equal(upstream.state.calls, 1);
  await c.close();
});

test("answers with plain JSON to an app that doesn't take event streams, and refuses unknown sessions", async (t) => {
  const { base } = await startServe(t, { pay: { command: process.execPath, args: [FAKE] } });
  const h = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Accept: "application/json" };
  const init = await fetch(`${base}/mcp/pay`, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
  assert.equal(init.headers.get("content-type"), "application/json");
  const sid = init.headers.get("mcp-session-id");
  assert.equal((await init.json()).result.serverInfo.name, "fake");
  const list = await fetch(`${base}/mcp/pay`, { method: "POST", headers: { ...h, "Mcp-Session-Id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
  assert.equal((await list.json()).result.tools.length, 4);
  const bad = await fetch(`${base}/mcp/pay`, { method: "POST", headers: { ...h, "Mcp-Session-Id": "nope" }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) });
  assert.equal(bad.status, 404);
  assert.equal((await fetch(`${base}/mcp/other`, { method: "POST", headers: h, body: "{}" })).status, 404);
  await fetch(`${base}/mcp/pay`, { method: "DELETE", headers: { ...h, "Mcp-Session-Id": sid } });
});

test("the page opens with ?key= and stays signed in with a cookie", async (t) => {
  const { base } = await startServe(t, { pay: { command: process.execPath, args: [FAKE] } });
  const r = await fetch(`${base}/?key=${KEY}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const cookie = r.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const page = await fetch(`${base}/`, { headers: { Cookie: cookie.split(";")[0] } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Receipts/);
  const data = await fetch(`${base}/api/data`, { headers: { Cookie: cookie.split(";")[0] } });
  assert.ok(Array.isArray((await data.json()).receipts));
});

test("won't listen beyond this computer without a key", () => {
  const cfg = path.join(tmp(), "receipts.json");
  fs.writeFileSync(cfg, JSON.stringify({ servers: { pay: { command: "node" } } }));
  const env = { ...process.env, RECEIPTS_TOKEN: "" };
  const out = spawnSync(process.execPath, [BIN, "serve", "--config", cfg, "--host", "0.0.0.0", "--port", "0"], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(out.status, 2);
  assert.match(out.stdout, /set RECEIPTS_TOKEN/);
  const bad = spawnSync(process.execPath, [BIN, "serve", "--config", path.join(tmp(), "missing.json")], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /couldn't read/);
});

test("records cloud sessions' hook reports sent to /hook/<app>", async (t) => {
  const { base, dir } = await startServe(t, {});
  const report = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git push origin main" }, tool_response: {} };
  const post = (p, body, headers = { Authorization: `Bearer ${KEY}` }) => fetch(`${base}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await post("/hook/claude-code", report, {})).status, 401, "needs the key");
  assert.equal((await post("/hook/notepad", report)).status, 404);
  assert.equal((await fetch(`${base}/hook/claude-code`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "not json" })).status, 400);
  assert.equal((await post("/hook/claude-code", report)).status, 204);
  const start = readJsonl(dir).find((e) => e.phase === "start");
  assert.equal(start.args.command, "git push origin main");
  assert.equal(start.client, "Claude Code (cloud)");
});

test("the committed cloud hook sends reports with curl, and does nothing without RECEIPTS_URL", async (t) => {
  const { cloudHookCommand } = await import("../src/hooks.js");
  const { base, dir } = await startServe(t, {});
  // Async: the server runs in this process, so a blocking spawn would starve it.
  const sh = (env) =>
    new Promise((resolve) => {
      const c = spawn("sh", ["-c", cloudHookCommand()], { env: { PATH: process.env.PATH, ...env } });
      let stdout = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.on("close", (status) => resolve({ status, stdout }));
      c.stdin.end(input);
    });
  const input = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "/repo/x.js" }, tool_response: {} });
  const off = await sh({});
  assert.equal(off.status, 0);
  assert.equal(readJsonl(dir).length, 0);
  const on = await sh({ RECEIPTS_URL: base, RECEIPTS_TOKEN: KEY });
  assert.equal(on.status, 0);
  assert.equal(on.stdout, "", "prints nothing");
  assert.equal(readJsonl(dir).find((e) => e.phase === "start").args.path, "/repo/x.js");
  const down = await sh({ RECEIPTS_URL: "http://127.0.0.1:9", RECEIPTS_TOKEN: KEY });
  assert.equal(down.status, 0, "a server that's down never blocks the agent");
});

test("the OpenCode plugin sends each tool call to the server", async (t) => {
  const { base, dir } = await startServe(t, {});
  process.env.RECEIPTS_URL = base;
  process.env.RECEIPTS_TOKEN = KEY;
  t.after(() => { delete process.env.RECEIPTS_URL; delete process.env.RECEIPTS_TOKEN; });
  const { Receipts } = await import("../integrations/opencode/receipts.js");
  const hooks = await Receipts({});
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "s1", callID: "c1" }, { args: { command: "git push origin main" } });
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s1", callID: "c1" }, { title: "", output: "", metadata: {} });
  const start = readJsonl(dir).find((e) => e.phase === "start");
  assert.equal(start.client, "OpenCode (cloud)");
  assert.equal(start.args.command, "git push origin main");
});
