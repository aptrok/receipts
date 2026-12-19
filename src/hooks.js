// What coding agents do with their own tools (shell commands, file edits) never passes through a
// tool server, so Receipts asks the app to tell it: a hook that runs after each tool call.
// Claude Code, Codex and Gemini CLI each have one. The hook writes a receipt and exits; it never
// blocks the app and prints nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as store from "./store.js";
import { classify } from "./classify.js";

const MARK = /receipts\.js"?\s+hook\b/; // how we recognise our own hook in an app's settings

// Where each app keeps its hooks, and which event fires after a tool call.
export function hookApps(home = os.homedir(), env = process.env) {
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  return [
    { app: "Claude Code", id: "claude-code", dir: path.join(home, ".claude"), file: path.join(home, ".claude", "settings.json"), events: ["PostToolUse", "PostToolUseFailure"] },
    { app: "Codex", id: "codex", dir: codexHome, file: path.join(codexHome, "hooks.json"), events: ["PostToolUse"] },
    { app: "Gemini CLI", id: "gemini", dir: path.join(home, ".gemini"), file: path.join(home, ".gemini", "settings.json"), events: ["AfterTool"] },
  ];
}

function readJson(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.trim() ? JSON.parse(text) : {};
  } catch (e) {
    return e.code === "ENOENT" ? {} : null; // null: there, but not JSON we can safely rewrite
  }
}

function writeJson(file, data) {
  const backup = file + ".receipts-backup";
  if (!fs.existsSync(backup) && fs.existsSync(file)) fs.copyFileSync(file, backup);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

const ours = (group) => Array.isArray(group?.hooks) && group.hooks.some((h) => MARK.test(String(h?.command || "")));

// Apps on this computer, and whether our hook is in each.
export function findHookApps(opts = {}) {
  return hookApps(opts.home, opts.env)
    .filter((a) => fs.existsSync(a.dir))
    .map((a) => {
      const data = readJson(a.file);
      const on = !!data && a.events.every((ev) => (data.hooks?.[ev] || []).some(ours));
      return { ...a, readable: data !== null && typeof data === "object" && !Array.isArray(data), on };
    });
}

const quote = (s) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);

export function hookCommand(run, id) {
  const env = run.env?.RECEIPTS_DIR ? (process.platform === "win32" ? "" : `RECEIPTS_DIR=${quote(run.env.RECEIPTS_DIR)} `) : "";
  return `${env}${[run.command, ...run.args].map(quote).join(" ")} hook ${id}`;
}

export function installHooks(apps, run) {
  const done = [];
  for (const a of apps) {
    if (!a.readable) continue;
    const data = readJson(a.file);
    if (!data || typeof data !== "object") continue;
    const hooks = { ...(data.hooks || {}) };
    for (const ev of a.events) {
      const list = (Array.isArray(hooks[ev]) ? hooks[ev] : []).filter((g) => !ours(g));
      list.push({ hooks: [{ type: "command", command: hookCommand(run, a.id), ...(a.id === "gemini" ? { name: "receipts" } : {}) }] });
      hooks[ev] = list;
    }
    writeJson(a.file, { ...data, hooks });
    done.push(a.app);
  }
  return done;
}

export function removeHooks(apps) {
  const done = [];
  for (const a of apps) {
    const data = readJson(a.file);
    if (!data?.hooks) continue;
    let n = 0;
    const hooks = { ...data.hooks };
    for (const ev of Object.keys(hooks)) {
      if (!Array.isArray(hooks[ev])) continue;
      const kept = hooks[ev].filter((g) => !ours(g));
      n += hooks[ev].length - kept.length;
      if (kept.length) hooks[ev] = kept;
      else delete hooks[ev];
    }
    if (!n) continue;
    const next = { ...data, hooks };
    if (!Object.keys(hooks).length) delete next.hooks;
    writeJson(a.file, next);
    done.push(a.app);
  }
  return done;
}

// ---------- turning a hook's report into a receipt ----------

// Secrets that turn up inside shell commands.
export function scrub(s) {
  return String(s)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1••••••")
    .replace(/\b((?:sk|rk|pk)_(?:live|test)_)[A-Za-z0-9]{8,}/g, "$1••••••")
    .replace(/\b(gh[pousr]_|github_pat_|xox[abprs]-|AKIA|glpat-)[A-Za-z0-9_-]{8,}/g, "$1••••••")
    .replace(/((?:api[_-]?key|token|secret|password|passwd|pwd)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi, "$1••••••")
    .replace(/(:\/\/[^:/\s]+:)[^@\s]+@/g, "$1••••••@");
}

// Shell commands that only look: counted as reads, like a tool server's get_ and list_ tools.
const LOOKS = new Set(
  ("ls ll la cat head tail less more grep rg ag find fd tree pwd echo printf which whereis type file stat wc du df " +
    "diff cmp sort uniq cut tr jq yq date env printenv uname whoami id hostname ps top free uptime nl od xxd " +
    "realpath dirname basename readlink test true sleep man help history").split(" "),
);
const GIT_LOOKS = new Set("status log diff show branch remote ls-files ls-tree rev-parse describe blame shortlog grep reflog config".split(" "));

export function commandLooks(cmd) {
  const parts = String(cmd).split(/&&|\|\||;|\||\n/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return true;
  return parts.every((p) => {
    if (/(^|\s)>{1,2}\s*[^&\s]/.test(p.replace(/2>&1|>\s*\/dev\/null/g, ""))) return false; // writes a file
    const words = p.replace(/^(\w+=\S*\s+)+/, "").split(/\s+/);
    let w = words[0]?.replace(/^.*\//, "") || "";
    if (w === "sudo" || w === "time" || w === "command") w = words[1] || "";
    if (w === "git") return GIT_LOOKS.has(words.find((x, i) => i > 0 && !x.startsWith("-")) || "") && !/\s(-D|-d|--delete|set-url|add|rm)\b/.test(p);
    if (w === "sed") return !/\s-i/.test(p);
    if (w === "find") return !/\s-(delete|exec)/.test(p);
    return LOOKS.has(w);
  });
}

// Harnesses that can report to Receipts. The last three send through a plugin or hook snippet
// (integrations/), shaped like Claude Code's report: { tool_name, tool_input, error }.
export const CLIENTS = { "claude-code": "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode", openclaw: "OpenClaw", hermes: "Hermes" };

const BUILT_IN = {
  // Claude Code
  Bash: "run_command", Write: "write_file", Edit: "edit_file", MultiEdit: "edit_file", NotebookEdit: "edit_notebook",
  // Codex
  shell: "run_command", exec_command: "run_command", local_shell: "run_command", apply_patch: "edit_files",
  // Gemini CLI
  run_shell_command: "run_command", write_file: "write_file", replace: "edit_file",
  // OpenCode
  bash: "run_command", write: "write_file", edit: "edit_file", patch: "edit_files",
  // OpenClaw (apply_patch is shared with Codex)
  exec: "run_command",
  // Hermes
  terminal: "run_command",
};
const READS = new Set(
  ("Read Glob Grep LS WebSearch WebFetch NotebookRead TodoWrite Task ExitPlanMode BashOutput KillShell ListMcpResourcesTool ReadMcpResourceTool " +
    "read_file read_many_files list_directory glob search_file_content google_web_search web_fetch save_memory view_image update_plan " +
    "read grep list webfetch todowrite todoread search_files web_search").split(" "),
);

function patchFiles(patch) {
  const out = [];
  for (const m of String(patch).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim());
  return out;
}

// One hook report, as events for the log (none for things that aren't tool calls).
export function toEvents(app, input, proxied = new Set()) {
  const name = String(input?.tool_name || "");
  if (!name) return [];
  const client = CLIENTS[app] || app;
  const t = new Date().toISOString();
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const failed = input.hook_event_name === "PostToolUseFailure" || !!input.tool_response?.error;
  const error = failed ? String(input.error || input.tool_response?.error?.message || input.tool_response?.error || "Error").slice(0, 280) : undefined;
  const base = { v: 1, client, via: "hook", t };

  // A tool server's tool: mcp__server__tool (Claude Code), mcp_server_tool (Gemini CLI).
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name) || (app === "gemini" && input.mcp_context?.server_name ? [null, input.mcp_context.server_name, name.replace(/^mcp_/, "").slice(String(input.mcp_context.server_name).length + 1)] : null);
  if (mcp) {
    const [, raw, tool] = mcp;
    const server = String(raw).replace(/^claude_ai_/, ""); // claude.ai connectors used from Claude Code
    const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (proxied.has(norm(server))) return []; // Receipts already saw it on the way through
    const meta = classify(tool);
    if (meta.kind === "read") return [{ ...base, phase: "read", server, tool }];
    const id = store.newId();
    const args = store.clean(ti);
    return [
      { ...base, id, phase: "start", server, tool, tags: meta.tags, args, key: store.callKey(server, tool, ti) },
      { v: 1, id, t, phase: "end", status: failed ? "error" : "ok", error },
    ];
  }

  if (READS.has(name)) return [{ ...base, phase: "read", server: client, tool: name }];
  const tool = BUILT_IN[name] || name;
  let args;
  if (tool === "run_command") {
    const cmd = Array.isArray(ti.command) ? ti.command.join(" ") : ti.command ?? ti.cmd ?? "";
    // Codex runs commands as ["bash", "-lc", "..."]: keep the part that matters.
    const shown = String(cmd).replace(/^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+/, "").replace(/^(["'])([\s\S]*)\1$/, "$2");
    if (/^apply_patch\b/.test(shown)) args = { files: patchFiles(shown), path: patchFiles(shown)[0] };
    else {
      if (commandLooks(shown)) return [{ ...base, phase: "read", server: client, tool }];
      args = { command: scrub(shown).slice(0, 400), ...(ti.description ? { description: String(ti.description).slice(0, 200) } : {}) };
    }
  } else if (tool === "edit_files") {
    const files = patchFiles(ti.command ?? ti.input ?? ti.patch ?? ti.patchText ?? "");
    args = { files, path: files[0] };
  } else if (BUILT_IN[name]) {
    args = { path: ti.file_path ?? ti.filePath ?? ti.path ?? ti.notebook_path ?? ti.absolute_path };
  } else {
    if (classify(name).kind === "read") return [{ ...base, phase: "read", server: client, tool: name }];
    args = store.clean(ti);
  }
  const id = store.newId();
  return [
    { ...base, id, phase: "start", server: client, tool: args.files ? "edit_files" : tool, tags: [], args },
    { v: 1, id, t, phase: "end", status: failed ? "error" : "ok", error },
  ];
}

// Names of the tool servers Receipts is in front of, so a hook doesn't count their calls twice.
const proxiedFile = () => path.join(store.dir(), "proxied.json");
export function saveProxied(names) {
  try {
    fs.mkdirSync(store.dir(), { recursive: true });
    fs.writeFileSync(proxiedFile(), JSON.stringify([...new Set(names)].sort()) + "\n");
  } catch {}
}
function proxied() {
  try {
    return new Set(JSON.parse(fs.readFileSync(proxiedFile(), "utf8")).map((s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "")));
  } catch {
    return new Set();
  }
}

// `receipts hook <app>`: read the report on stdin, write the receipt, exit 0 whatever happens.
export async function runHook(app) {
  let text = "";
  try {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 4 * 1024 * 1024) break;
    }
    for (const e of toEvents(app, JSON.parse(text), proxied())) store.append(e);
  } catch {}
  process.exit(0);
}

// ---------- cloud sessions ----------
// A cloud session (Claude Code on the web, and the like) runs on a machine that is thrown away
// when it ends, so a receipt written there is lost. Its hook sends each report to your own
// `receipts serve` instead, which keeps it. The hook is one curl command: curl is already on
// those machines and follows their HTTPS proxy, and nothing has to be installed first. Without
// RECEIPTS_URL it does nothing, so it's safe to commit for everyone who uses the repository.
const CLOUD_MARK = /RECEIPTS_URL.*\/hook\//;
export const cloudHookCommand = (app = "claude-code") =>
  `[ -z "$RECEIPTS_URL" ] || curl -s -m 5 -o /dev/null -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $RECEIPTS_TOKEN" --data-binary @- "$RECEIPTS_URL/hook/${app}" || true`;

const cloudOurs = (group) => Array.isArray(group?.hooks) && group.hooks.some((h) => CLOUD_MARK.test(String(h?.command || "")));

// Adds the cloud hook to a repository's shared settings for Claude Code (.claude/settings.json),
// Codex (.codex/hooks.json, used once the project is trusted) and Gemini CLI (.gemini/settings.json),
// replacing an older copy and keeping everything else. No backup files: they would get committed.
const REPO_HOOKS = [
  { id: "claude-code", file: [".claude", "settings.json"], events: ["PostToolUse", "PostToolUseFailure"] },
  { id: "codex", file: [".codex", "hooks.json"], events: ["PostToolUse"] },
  { id: "gemini", file: [".gemini", "settings.json"], events: ["AfterTool"] },
];
export function writeCloudHook(repo, apps = REPO_HOOKS.map((a) => a.id)) {
  const written = [];
  for (const a of REPO_HOOKS.filter((a) => apps.includes(a.id))) {
    const file = path.join(repo, ...a.file);
    const data = readJson(file);
    if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error(`${file} isn't JSON Receipts can safely change`);
    const hooks = { ...(data.hooks || {}) };
    for (const ev of a.events) {
      const list = (Array.isArray(hooks[ev]) ? hooks[ev] : []).filter((g) => !cloudOurs(g));
      list.push({ hooks: [{ type: "command", command: cloudHookCommand(a.id), ...(a.id === "gemini" ? { name: "receipts" } : {}) }] });
      hooks[ev] = list;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...data, hooks }, null, 2) + "\n");
    written.push(file);
  }
  return written;
}
