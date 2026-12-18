import { test } from "node:test";
import assert from "node:assert/strict";
import { BIN, tmp, mcpClient, text, readJsonl } from "./helpers.js";
import { startFakeHttp } from "./fixtures/fake-http-server.js";
import { wrap, unwrap, isWrapped, inner, canWrap } from "../src/configs.js";

const served = (m) => JSON.parse(text(m)).call;
const bridge = (dir, url, extra = []) =>
  mcpClient(process.execPath, [BIN, "run", "--name", "stripe", "--url", url, ...extra], { RECEIPTS_DIR: dir });

// Follows the sign-in page's redirect back to Receipts, as a browser would.
const fakeBrowser = (url) => fetch(url, { redirect: "manual" }).then((r) => fetch(r.headers.get("location")));

test("passes calls to a server at a URL and stops a repeat", async (t) => {
  const srv = await startFakeHttp();
  t.after(() => srv.close());
  const dir = tmp();
  const p = bridge(dir, srv.url);
  const init = await p.start();
  assert.equal(init.result.serverInfo.name, "fake-http");
  assert.equal((await p.request("tools/list")).result.tools.length, 2);
  const first = await p.call("create_refund", { payment_intent: "pi_1", amount: 700 });
  assert.equal(served(first), 1);
  const again = await p.call("create_refund", { payment_intent: "pi_1", amount: 700 });
  assert.match(text(again), /Receipts stopped this call/);
  assert.equal(srv.state.calls, 1, "the repeat never reached the server");
  await p.close();
  const end = readJsonl(dir).find((e) => e.phase === "end");
  assert.deepEqual(end.amount, { value: 700, currency: "usd", minor: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(srv.state.deleted, 1, "the session is closed on the way out");
});

test("reads answers sent as an event stream", async () => {
  const srv = await startFakeHttp({ sseAnswers: true });
  const dir = tmp();
  const p = bridge(dir, srv.url);
  await p.start();
  await p.request("tools/list");
  assert.equal(served(await p.call("create_refund", { payment_intent: "pi_2" })), 1);
  await p.close();
  await srv.close();
});

test("falls back to the older HTTP+SSE transport", async () => {
  const srv = await startFakeHttp({ legacy: true });
  const dir = tmp();
  const p = bridge(dir, srv.url);
  await p.start();
  await p.request("tools/list");
  assert.equal(served(await p.call("create_refund", { payment_intent: "pi_3" })), 1);
  assert.match(text(await p.call("create_refund", { payment_intent: "pi_3" })), /Receipts stopped/);
  await p.close();
  await srv.close();
});

test("an unreachable server answers with an error instead of hanging", async () => {
  const dir = tmp();
  const p = bridge(dir, "http://127.0.0.1:9/mcp");
  const init = await p.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
  assert.match(init.error.message, /Receipts couldn't reach 127\.0\.0\.1:9/);
  await p.close();
});

test("signs in with OAuth once, then uses and refreshes the token", async () => {
  const srv = await startFakeHttp({ oauth: true });
  const dir = tmp();
  process.env.RECEIPTS_DIR = dir;
  const { signIn, needsSignIn, loadAuth } = await import("../src/oauth.js");

  const need = await needsSignIn(srv.url);
  assert.ok(need && /resource_metadata/.test(need.wwwAuth));
  await signIn(srv.url, { wwwAuth: need.wwwAuth, open: fakeBrowser });
  assert.equal(srv.state.lastResource, srv.url, "the token is asked for this server");
  assert.ok(loadAuth(srv.url).tokens.refresh_token);

  const p = bridge(dir, srv.url);
  await p.start();
  assert.equal(served(await p.call("create_refund", { payment_intent: "pi_4" })), 1);
  srv.expireTokens(); // the server forgets the token: Receipts refreshes it and tries again
  assert.equal(served(await p.call("create_refund", { payment_intent: "pi_5" })), 2);
  await p.close();
  await srv.close();
});

test("setup wraps a server at a URL and undo puts it back exactly", () => {
  const run = { command: "/usr/bin/node", args: ["/home/me/.aptrok/receipts/app/bin/receipts.js"] };
  const original = { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${EXAMPLE_KEY}" } };
  assert.equal(canWrap(original), "");
  const wrapped = wrap("example", original, run);
  assert.equal(wrapped.type, "stdio");
  assert.deepEqual(wrapped.args.slice(-4), ["run", "--name", "example", "--remote"]);
  assert.ok(isWrapped(wrapped));
  assert.deepEqual(inner(wrapped), { remote: original });
  assert.deepEqual(unwrap(wrapped), original);
  assert.equal(wrap("example", wrapped, run), wrapped, "wrapping twice changes nothing");
  const windsurf = { serverUrl: "https://mcp.example.com/sse" };
  assert.deepEqual(unwrap(wrap("w", windsurf, run)), windsurf);
  assert.equal(wrap("w", windsurf, run).type, undefined, "no type added where the app didn't use one");
});
