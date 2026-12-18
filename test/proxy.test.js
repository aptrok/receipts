import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BIN, FAKE, tmp, mcpClient, text, readJsonl } from "./helpers.js";

function proxy(dir, extra = []) {
  return mcpClient(process.execPath, [BIN, "run", "--name", "stripe", ...extra, "--", process.execPath, FAKE], { RECEIPTS_DIR: dir });
}
const served = (m) => JSON.parse(text(m)).call; // how many calls the server has handled

test("passes the tool list through and remembers what the server can do", async () => {
  const dir = tmp();
  const p = proxy(dir);
  const init = await p.start();
  assert.equal(init.result.serverInfo.name, "fake");
  const list = await p.request("tools/list");
  assert.deepEqual(list.result.tools.map((t) => t.name), ["create_refund", "get_balance", "send_note", "tidy_up"]);
  await p.close();
  const inv = JSON.parse(fs.readFileSync(path.join(dir, "tools.json"), "utf8"));
  const tools = Object.fromEntries(inv.servers.stripe.tools.map((t) => [t.name, t]));
  assert.equal(tools.create_refund.money, true);
  assert.equal(tools.get_balance.kind, "read");
  assert.equal(tools.tidy_up.guarded, false);
  assert.equal(inv.servers.stripe.client, "Claude");
});

test("stops an exact repeat of a refund and keeps the first one's receipt", async () => {
  const dir = tmp();
  const p = proxy(dir);
  await p.start();
  await p.request("tools/list");
  const first = await p.call("create_refund", { payment_intent: "pi_123", amount: 500 });
  assert.equal(first.result.isError, undefined);
  assert.equal(served(first), 1);

  const again = await p.call("create_refund", { amount: 500, payment_intent: "pi_123" }); // same details, other order
  assert.equal(again.result.isError, true);
  assert.match(text(again), /Receipts stopped this call/);
  assert.match(text(again), /went through a second ago|went through \d+ seconds ago/);

  const other = await p.call("create_refund", { payment_intent: "pi_123", amount: 300 });
  assert.equal(served(other), 2, "a different amount goes through, and the stopped call never reached the server");
  await p.close();

  const events = readJsonl(dir);
  const blocked = events.find((e) => e.phase === "blocked");
  const firstEnd = events.find((e) => e.phase === "end" && e.status === "ok");
  assert.ok(blocked, "the stop is recorded");
  assert.equal(blocked.repeatOf, firstEnd.id);
  assert.deepEqual(firstEnd.amount, { value: 500, currency: "usd", minor: true });
});

test("reads an amount the agent sent as text", async () => {
  const dir = tmp();
  const p = proxy(dir);
  await p.start();
  await p.request("tools/list");
  await p.call("create_refund", { payment_intent: "pi_s", amount: "500" });
  await p.close();
  const end = readJsonl(dir).find((e) => e.phase === "end");
  assert.deepEqual(end.amount, { value: 500, currency: "usd", minor: true });
  const { amountOf } = await import("../src/describe.js");
  assert.deepEqual(amountOf("stripe", "create_refund", { amount: "500", currency: "usd" }), { value: 5, currency: "usd" });
});

test("lets a retry through after a failure, and lets reads and safe changes repeat", async () => {
  const dir = tmp();
  const p = proxy(dir);
  await p.start();
  await p.request("tools/list");
  const a = await p.call("create_refund", { payment_intent: "pi_9", fail: true });
  const b = await p.call("create_refund", { payment_intent: "pi_9", fail: true });
  assert.equal(a.result.isError, true);
  assert.doesNotMatch(text(b), /Receipts stopped/);
  const r1 = await p.call("get_balance", {});
  const r2 = await p.call("get_balance", {});
  assert.equal(served(r2), served(r1) + 1);
  const t1 = await p.call("tidy_up", { x: 1 });
  const t2 = await p.call("tidy_up", { x: 1 });
  assert.equal(served(t2), served(t1) + 1);
  await p.close();
  const events = readJsonl(dir);
  assert.equal(events.filter((e) => e.phase === "read").length, 2);
  assert.equal(events.filter((e) => e.phase === "end" && e.status === "error").length, 2);
  assert.equal(events.filter((e) => e.phase === "blocked").length, 0);
});

test("an allowance lets one repeat through", async () => {
  const dir = tmp();
  process.env.RECEIPTS_DIR = dir;
  const store = await import("../src/store.js");
  const p = proxy(dir);
  await p.start();
  await p.request("tools/list");
  const args = { payment_intent: "pi_7", amount: 100 };
  await p.call("create_refund", args);
  assert.equal((await p.call("create_refund", args)).result.isError, true);
  store.allow(store.callKey("stripe", "create_refund", args), 30);
  const allowed = await p.call("create_refund", args);
  assert.equal(served(allowed), 2);
  assert.equal((await p.call("create_refund", args)).result.isError, true, "the allowance is used up");
  await p.close();
});

test("stops a repeat sent while the first is still running", async () => {
  const dir = tmp();
  const p = proxy(dir);
  await p.start();
  await p.request("tools/list");
  const slow = p.call("create_refund", { payment_intent: "pi_slow", slowMs: 400 });
  await new Promise((r) => setTimeout(r, 50));
  const again = await p.call("create_refund", { payment_intent: "pi_slow", slowMs: 400 });
  assert.match(text(again), /still running/);
  assert.equal(served(await slow), 1);
  await p.close();
});

test("--allow-repeats only records", async () => {
  const dir = tmp();
  const p = proxy(dir, ["--allow-repeats"]);
  await p.start();
  await p.request("tools/list");
  await p.call("create_refund", { payment_intent: "pi_1" });
  const again = await p.call("create_refund", { payment_intent: "pi_1" });
  assert.equal(served(again), 2);
  await p.close();
  assert.equal(readJsonl(dir).filter((e) => e.phase === "end").length, 2);
});

test("exits when the app closes the connection, and passes the server's exit code on", async () => {
  const dir = tmp();
  const p = proxy(dir);
  await p.start();
  assert.equal(await p.close(), 0);
  const bad = mcpClient(process.execPath, [BIN, "run", "--name", "x", "--", "definitely-not-a-command-xyz"], { RECEIPTS_DIR: dir });
  const code = await new Promise((r) => bad.child.on("exit", r));
  assert.notEqual(code, 0);
});
