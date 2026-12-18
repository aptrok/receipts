import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BIN, FAKE, tmp, readJsonl } from "./helpers.js";
import { toEvents, commandLooks, scrub, findHookApps, installHooks, removeHooks } from "../src/hooks.js";

const phases = (evs) => evs.map((e) => e.phase);

test("turns Claude Code's own tool calls into receipts", () => {
  const edit = toEvents("claude-code", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "/repo/app.js", old_string: "a", new_string: "b" }, tool_response: {} });
  assert.deepEqual(phases(edit), ["start", "end"]);
  assert.equal(edit[0].tool, "edit_file");
  assert.deepEqual(edit[0].args, { path: "/repo/app.js" }, "the file, not its contents");
  assert.equal(edit[0].client, "Claude Code");
  assert.equal(edit[1].status, "ok");

  const push = toEvents("claude-code", { tool_name: "Bash", tool_input: { command: "git push origin main", description: "Push" } });
  assert.equal(push[0].tool, "run_command");
  assert.equal(push[0].args.command, "git push origin main");

  assert.deepEqual(phases(toEvents("claude-code", { tool_name: "Bash", tool_input: { command: "git status && ls -la | grep x" } })), ["read"]);
  assert.deepEqual(phases(toEvents("claude-code", { tool_name: "Read", tool_input: { file_path: "/x" } })), ["read"]);

  const failed = toEvents("claude-code", { hook_event_name: "PostToolUseFailure", tool_name: "Write", tool_input: { file_path: "/x" }, error: "EACCES" });
  assert.equal(failed[1].status, "error");
  assert.equal(failed[1].error, "EACCES");
});

test("records a tool server's calls seen by the hook, unless Receipts is already in front of that server", () => {
  const input = { tool_name: "mcp__claude_ai_Linear__create_issue", tool_input: { title: "Bug", api_key: "secret" } };
  const evs = toEvents("claude-code", input);
  assert.equal(evs[0].server, "Linear");
  assert.equal(evs[0].tool, "create_issue");
  assert.equal(evs[0].args.api_key, "••••••");
  assert.deepEqual(toEvents("claude-code", { tool_name: "mcp__stripe__create_refund", tool_input: {} }, new Set(["stripe"])), []);
});

test("turns Codex's commands and patches into receipts", () => {
  const cmd = toEvents("codex", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: ["bash", "-lc", "npm publish"] } });
  assert.equal(cmd[0].args.command, "npm publish");
  assert.equal(cmd[0].client, "Codex");
  const patch = "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: src/b.js\n+z\n*** End Patch";
  const p = toEvents("codex", { tool_name: "apply_patch", tool_input: { command: patch } });
  assert.equal(p[0].tool, "edit_files");
  assert.deepEqual(p[0].args.files, ["src/a.js", "src/b.js"]);
  const viaShell = toEvents("codex", { tool_name: "Bash", tool_input: { command: ["bash", "-lc", `apply_patch <<'EOF'\n${patch}\nEOF`] } });
  assert.deepEqual(viaShell[0].args.files, ["src/a.js", "src/b.js"]);
});

test("tells commands that only look from ones that change things", () => {
  for (const c of ["ls", "cat a.txt | head -5", "git log --oneline -3", "rg foo src", "find . -name '*.js'", "echo hi > /dev/null", "sed -n 1,5p f"])
    assert.equal(commandLooks(c), true, c);
  for (const c of ["rm -rf build", "echo hi > out.txt", "git push", "git branch -D x", "sed -i s/a/b/ f", "find . -delete", "npm install", "curl -X POST https://x"])
    assert.equal(commandLooks(c), false, c);
});

test("hides secrets inside commands", () => {
  const s = scrub(`curl -H "Authorization: Bearer abcdefghijklmnop" https://u:hunter2@x.com --data token=xyz123 && echo sk_live_abcdefghijkl ghp_abcdefghijklmnop`);
  assert.doesNotMatch(s, /abcdefghijklmnop|hunter2|xyz123|sk_live_abcdefghijkl/);
  assert.match(s, /Bearer ••••••/);
});

test("adds the hooks to Claude Code and Codex, keeps the user's own, and takes only ours out", () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".claude"));
  fs.mkdirSync(path.join(home, ".codex"));
  const mine = { matcher: "Edit", hooks: [{ type: "command", command: "prettier --write" }] };
  const settings = { model: "opus", hooks: { PostToolUse: [mine] } };
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(settings));
  const apps = findHookApps({ home, env: {} });
  assert.deepEqual(apps.map((a) => a.app), ["Claude Code", "Codex"]);
  const run = { command: "/usr/bin/node", args: ["/home/me/.aptrok/receipts/app/bin/receipts.js"] };
  assert.deepEqual(installHooks(apps, run), ["Claude Code", "Codex"]);
  installHooks(apps, run); // again: still one of ours
  const after = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
  assert.equal(after.model, "opus");
  assert.equal(after.hooks.PostToolUse.length, 2);
  assert.deepEqual(after.hooks.PostToolUse[0], mine);
  assert.equal(after.hooks.PostToolUse[1].hooks[0].command, "/usr/bin/node /home/me/.aptrok/receipts/app/bin/receipts.js hook claude-code");
  assert.ok(after.hooks.PostToolUseFailure);
  const codex = JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"));
  assert.match(codex.hooks.PostToolUse[0].hooks[0].command, /hook codex$/);
  assert.ok(findHookApps({ home, env: {} }).every((a) => a.on));

  removeHooks(findHookApps({ home, env: {} }));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")), settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8")), {});
});

test("the hook command writes a receipt and always exits cleanly", () => {
  const dir = tmp();
  const env = { ...process.env, RECEIPTS_DIR: dir };
  const input = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "/repo/notes.md", content: "x" }, tool_response: { filePath: "/repo/notes.md" } });
  const out = spawnSync(process.execPath, [BIN, "hook", "claude-code"], { env, input, encoding: "utf8" });
  assert.equal(out.status, 0);
  assert.equal(out.stdout, "");
  const evs = readJsonl(dir);
  assert.equal(evs[0].tool, "write_file");
  assert.equal(evs[0].args.path, "/repo/notes.md");
  const junk = spawnSync(process.execPath, [BIN, "hook", "claude-code"], { env, input: "not json", encoding: "utf8" });
  assert.equal(junk.status, 0);
});

test("set up adds the hooks for a coding agent with no tool servers, and undo takes them out", () => {
  const home = tmp(), cwd = tmp();
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { pay: { command: process.execPath, args: [FAKE] } } }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), RECEIPTS_DIR: path.join(home, "d"), NO_COLOR: "1" };
  const out = spawnSync(process.execPath, [BIN, "--yes", "--no-open", "--no-scan"], { cwd, env, encoding: "utf8" });
  assert.match(out.stdout, /Claude Code also runs commands and edits files/);
  assert.match(out.stdout, /Receipts is on for 1 server, and what Claude Code does itself\./);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "d", "proxied.json"), "utf8")), ["pay"]);
  const again = spawnSync(process.execPath, [BIN, "--yes", "--no-open", "--no-scan"], { cwd, env, encoding: "utf8" });
  assert.match(again.stdout, /already on for your server and Claude Code/);
  const undo = spawnSync(process.execPath, [BIN, "undo"], { cwd, env, encoding: "utf8" });
  assert.match(undo.stdout, /Took Receipts out of 1 server and the hooks in Claude Code/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).hooks, undefined);
});
