import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { tmp } from "./helpers.js";

const dir = tmp();
process.env.RECEIPTS_DIR = dir;
const store = await import("../src/store.js");
const { createViewer } = await import("../src/viewer.js");

let server, port;
before(async () => {
  const t = new Date().toISOString();
  const key = store.callKey("stripe", "create_refund", { payment_intent: "pi_1" });
  store.append({ v: 1, id: "r_1", t, phase: "start", server: "stripe", tool: "create_refund", tags: ["money", "guarded"], args: { payment_intent: "pi_1" }, key, client: "Claude" });
  store.append({ v: 1, id: "r_1", t, phase: "end", status: "ok", ms: 400, key, result: "ok", amount: { value: 1999, currency: "usd", minor: true } });
  store.append({ v: 1, id: "r_2", t, phase: "blocked", server: "stripe", tool: "create_refund", tags: ["money", "guarded"], args: { payment_intent: "pi_1" }, key, repeatOf: "r_1", repeatT: t });
  store.append({ v: 1, t, phase: "read", server: "stripe", tool: "list_charges" });
  server = createViewer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});
after(() => server.close());

function req(pathname, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: pathname, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (d) => (data += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

test("serves the page with a strict content policy", async () => {
  const r = await req("/");
  assert.equal(r.status, 200);
  assert.match(r.body, /<title>Receipts<\/title>/);
  assert.match(r.headers["content-security-policy"], /default-src 'none'/);
});

test("returns today's receipts with amounts worked out", async () => {
  const r = JSON.parse((await req("/api/data?range=1")).body);
  assert.equal(r.reads, 1);
  assert.equal(r.receipts.length, 2);
  const done = r.receipts.find((x) => x.id === "r_1");
  assert.deepEqual(done.money, { value: 19.99, currency: "usd" });
  assert.equal(done.title, "Create refund");
  assert.equal(r.receipts.find((x) => x.id === "r_2").status, "blocked");
});

test("refuses other host names and other sites", async () => {
  assert.equal((await req("/api/data", { headers: { host: "evil.example" } })).status, 403);
  const key = store.callKey("stripe", "create_refund", { payment_intent: "pi_1" });
  const body = JSON.stringify({ key });
  assert.equal((await req("/api/allow", { method: "POST", body, headers: { "content-type": "application/json", origin: "http://evil.example" } })).status, 403);
  assert.equal((await req("/api/allow", { method: "POST", body, headers: { "content-type": "text/plain" } })).status, 403);
});

test("allows a stopped repeat once", async () => {
  const key = store.callKey("stripe", "create_refund", { payment_intent: "pi_1" });
  const r = await req("/api/allow", { method: "POST", body: JSON.stringify({ key }), headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` } });
  assert.equal(r.status, 200);
  assert.ok(store.allowances()[key]);
  assert.equal((await req("/api/allow", { method: "POST", body: '{"key":"../x"}', headers: { "content-type": "application/json" } })).status, 400);
});

test("exports CSV and serves example data on request", async () => {
  const csv = (await req("/export.csv?range=1")).body.split("\n");
  assert.equal(csv[0], "time,server,tool,status,summary,amount,currency,app,arguments,result,error,receipt");
  assert.ok(csv.some((l) => l.includes("stopped")));
  const demo = JSON.parse((await req("/api/data?demo=1")).body);
  assert.equal(demo.demo, true);
  assert.ok(demo.receipts.some((x) => x.status === "blocked"));
  assert.ok(!fs.existsSync(path.join(dir, "demo")), "example data is never written");
});

test("running open again reopens the page that's already running", async (t) => {
  const { spawn } = await import("node:child_process");
  const { BIN, tmp } = await import("./helpers.js");
  const env = { ...process.env, RECEIPTS_DIR: tmp() };
  const port = String(46000 + Math.floor(Math.random() * 1000));
  const first = spawn(process.execPath, [BIN, "open", "--no-open", "--port", port], { env });
  t.after(() => first.kill());
  await new Promise((r) => first.stdout.on("data", (d) => String(d).includes(port) && r()));

  const second = spawn(process.execPath, [BIN, "open", "--no-open", "--port", port], { env });
  let out = "";
  second.stdout.on("data", (d) => (out += d));
  const code = await new Promise((r) => second.on("exit", r));
  assert.equal(code, 0);
  assert.match(out, /already open/);
  assert.match(out, new RegExp(`127\\.0\\.0\\.1:${port}`));
});
