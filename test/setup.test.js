import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { BIN, FAKE, tmp, mcpClient, text, readJsonl } from "./helpers.js";
import { startFakeHttp } from "./fixtures/fake-http-server.js";
import { knownConfigs } from "../src/configs.js";

// Like spawnSync, but lets this process keep answering as the fake servers.
const runCli = (args, opts) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });

test("set up finds the apps, asks the servers, adds Receipts, records a change, and undo puts it all back", async (t) => {
  const open = await startFakeHttp();
  const locked = await startFakeHttp({ oauth: true });
  t.after(() => Promise.all([open.close(), locked.close()]));
  const home = tmp(), cwd = tmp(), data = path.join(tmp(), "data");
  const desktop = knownConfigs(cwd, home, process.platform, { XDG_CONFIG_HOME: path.join(home, ".config"), APPDATA: path.join(home, "AppData", "Roaming") }).find((c) => c.app === "Claude Desktop").file;
  fs.mkdirSync(path.dirname(desktop), { recursive: true });
  const original = {
    globalShortcut: "",
    mcpServers: {
      payments: { command: process.execPath, args: [FAKE] },
      broken: { command: "definitely-not-a-command-xyz" },
      docs: { url: open.url },
      notion: { url: locked.url },
    },
  };
  fs.writeFileSync(desktop, JSON.stringify(original, null, 2));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), RECEIPTS_DIR: data, NO_COLOR: "1" };

  const out = await runCli([BIN, "--yes", "--no-open"], { cwd, env });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Claude Desktop\s+payments · broken · docs · notion/);
  assert.match(out.stdout, /Your agent can change things with 4 tools, 2 of them with money\./);
  assert.match(out.stdout, /broken\s+couldn't check/);
  assert.match(out.stdout, /notion\s+not checked: needs you to sign in/);
  assert.match(out.stdout, /Left alone: notion \(not signed in\)/);
  assert.match(out.stdout, /Receipts is on for 3 servers\./);
  assert.match(out.stdout, /Restart Claude Desktop,/);

  const wrapped = JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers.payments;
  assert.equal(wrapped.command, process.execPath);
  assert.equal(wrapped.args[0], path.join(data, "app", "bin", "receipts.js"));
  assert.ok(fs.existsSync(path.join(data, "tools.json")), "what the servers can do is saved straight away");

  // Start the server the way the app now would, and make a change.
  const p = mcpClient(wrapped.command, wrapped.args, { ...wrapped.env, HOME: home });
  await p.start("claude-ai");
  const r = await p.call("create_refund", { payment_intent: "pi_1", amount: 250 });
  assert.match(text(r), /re_1/);
  await p.close();
  assert.ok(readJsonl(data).some((e) => e.phase === "end" && e.status === "ok"));

  const docs = JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers.docs;
  assert.deepEqual(docs.args.slice(-4), ["run", "--name", "docs", "--remote"]);
  const d = mcpClient(docs.command, docs.args, { ...docs.env, HOME: home });
  await d.start("claude-ai");
  assert.match(text(await d.call("create_refund", { payment_intent: "pi_9" })), /re_1/);
  await d.close();

  const again = await runCli([BIN, "--yes", "--no-open", "--no-scan"], { cwd, env });
  assert.match(again.stdout, /already on/);

  const log = spawnSync(process.execPath, [BIN, "log"], { cwd, env, encoding: "utf8" });
  assert.match(log.stdout, /Today · 2 changes · 0 stopped/);
  assert.match(log.stdout, /Create refund · \$2\.50 · pi_1/);

  const undo = spawnSync(process.execPath, [BIN, "undo"], { cwd, env, encoding: "utf8" });
  assert.match(undo.stdout, /Took Receipts out of 3 servers in Claude Desktop/);
  assert.deepEqual(JSON.parse(fs.readFileSync(desktop, "utf8")), original);
});

test("without a terminal, set up changes nothing unless told --yes", () => {
  const home = tmp(), cwd = tmp();
  fs.mkdirSync(path.join(home, ".cursor"));
  const file = path.join(home, ".cursor", "mcp.json");
  const before = JSON.stringify({ mcpServers: { a: { command: process.execPath, args: [FAKE] } } });
  fs.writeFileSync(file, before);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), RECEIPTS_DIR: path.join(home, "d"), NO_COLOR: "1" };
  const out = spawnSync(process.execPath, [BIN, "--no-open", "--no-scan"], { cwd, env, encoding: "utf8", input: "" });
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Nothing changed/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("says what to do when no apps are found", () => {
  const home = tmp();
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), RECEIPTS_DIR: path.join(home, "d"), NO_COLOR: "1" };
  const out = spawnSync(process.execPath, [BIN, "--no-open"], { cwd: home, env, encoding: "utf8" });
  assert.match(out.stdout, /No agent apps with tool servers found/);
  assert.match(out.stdout, /open --demo/);
});
