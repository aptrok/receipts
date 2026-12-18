import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { wrap, unwrap, isWrapped, inner, discover, applyAll, canWrap } from "../src/configs.js";
import { tmp } from "./helpers.js";

const run = { command: "/usr/local/bin/node", args: ["/home/a/.aptrok/receipts/app/bin/receipts.js"] };

test("wraps a local server and unwraps it back exactly", () => {
  const entry = { command: "npx", args: ["-y", "@stripe/mcp", "--tools=all"], env: { STRIPE_SECRET_KEY: "x" } };
  const w = wrap("stripe", entry, run);
  assert.equal(w.command, run.command);
  assert.deepEqual(w.args, [...run.args, "run", "--name", "stripe", "--", "npx", "-y", "@stripe/mcp", "--tools=all"]);
  assert.equal(isWrapped(w), true);
  assert.deepEqual(inner(w), { command: "npx", args: ["-y", "@stripe/mcp", "--tools=all"] });
  assert.deepEqual(unwrap(w), entry);
  assert.equal(wrap("stripe", w, run), w, "wrapping twice changes nothing");
});

test("refreshes an older npx-style wrap, and knows which servers it can sit in front of", () => {
  const old = { command: "npx", args: ["-y", "@aptrok/receipts", "run", "--name", "gh", "--", "docker", "run", "-i", "gh-mcp"] };
  assert.equal(isWrapped(old), true);
  const w = wrap("gh", old, run);
  assert.deepEqual(w.args.slice(-4), ["docker", "run", "-i", "gh-mcp"]);
  assert.equal(w.command, run.command);
  assert.equal(canWrap({ url: "https://mcp.example.com/mcp" }), "");
  assert.equal(canWrap({ type: "websocket" }), "unknown type");
  assert.equal(canWrap({ command: "x", enabled: false }), "turned off");
  assert.equal(canWrap({ command: "x", disabled: true }), "turned off");
  assert.equal(canWrap({ url: 42 }), "no url");
});

test("carries the data folder setting in and out", () => {
  const w = wrap("s", { command: "uvx", args: ["srv"] }, { ...run, env: { RECEIPTS_DIR: "/tmp/r" } });
  assert.deepEqual(w.env, { RECEIPTS_DIR: "/tmp/r" });
  assert.deepEqual(unwrap(w), { command: "uvx", args: ["srv"] });
});

test("finds Claude Code's user and per-folder servers and writes the file once", () => {
  const home = tmp(), cwd = tmp();
  const file = path.join(home, ".claude.json");
  const original = {
    numStartups: 12,
    mcpServers: { stripe: { type: "stdio", command: "npx", args: ["-y", "@stripe/mcp"] } },
    projects: { "/work/app": { allowedTools: [], mcpServers: { linear: { command: "npx", args: ["linear-mcp"] }, docs: { type: "http", url: "https://x" } } } },
  };
  fs.writeFileSync(file, JSON.stringify(original));
  const found = discover({ home, cwd, platform: "linux", env: {} });
  assert.deepEqual(found.map((f) => f.scope || "user"), ["user", "app"]);
  const { changed, apps } = applyAll(found, (name, e) => wrap(name, e, run));
  assert.equal(changed, 3);
  assert.deepEqual(apps, ["Claude Code"]);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.numStartups, 12, "other settings are kept");
  assert.equal(isWrapped(after.mcpServers.stripe), true);
  assert.equal(isWrapped(after.projects["/work/app"].mcpServers.linear), true);
  assert.deepEqual(inner(after.projects["/work/app"].mcpServers.docs), { remote: original.projects["/work/app"].mcpServers.docs });
  assert.deepEqual(JSON.parse(fs.readFileSync(file + ".receipts-backup", "utf8")), original, "a backup of the first version is kept");
  applyAll(discover({ home, cwd, platform: "linux", env: {} }), (name, e) => unwrap(e), { shared: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), original);
});

test("leaves shared project files and files with comments alone", () => {
  const home = tmp(), cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x" } } }));
  fs.mkdirSync(path.join(home, ".cursor"));
  const jsonc = '{\n  // my servers\n  "mcpServers": { "b": { "command": "y" }, },\n}\n';
  fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), jsonc);
  const found = discover({ home, cwd, platform: "linux", env: {} });
  assert.equal(found.find((f) => f.app === "Cursor").readOnly, true);
  assert.equal(found.find((f) => f.shared).list[0].name, "a");
  assert.equal(applyAll(found, (name, e) => wrap(name, e, run)).changed, 0);
  assert.equal(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"), jsonc);
  assert.equal(applyAll(found, (name, e) => wrap(name, e, run), { shared: true }).changed, 1);
});
