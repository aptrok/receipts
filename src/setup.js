// The default command: find the agent apps, show what their tools can change, and put Receipts in front.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "./store.js";
import { discover, applyAll, wrap, unwrap, inner, isWrapped, label } from "./configs.js";
import { remoteFrom } from "./proxy.js";
import { needsSignIn, signIn, loadAuth } from "./oauth.js";
import { findHookApps, installHooks, removeHooks, saveProxied, hookApps } from "./hooks.js";
import { listTools } from "./scan.js";
import { humanTool } from "./describe.js";
import { c, say, tick, spinner, ask, pad } from "./term.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const list = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);

function copy(from, to) {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const f of fs.readdirSync(from)) copy(path.join(from, f), path.join(to, f));
  } else fs.copyFileSync(from, to);
}

// A copy of Receipts in the data folder, started with this computer's node: no npx and no network
// each time an app starts a server, and it keeps working offline.
export function installApp() {
  const dest = path.join(store.dir(), "app");
  if (path.resolve(ROOT) !== path.resolve(dest)) {
    const tmp = `${dest}.${process.pid}.new`;
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const part of ["bin", "src", "package.json"]) copy(path.join(ROOT, part), path.join(tmp, part));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  }
  const run = { command: process.execPath, args: [path.join(dest, "bin", "receipts.js")] };
  if (process.env.RECEIPTS_DIR) run.env = { RECEIPTS_DIR: store.dir() };
  return run;
}

const signsInOnStart = (cmd) => [cmd.command, ...cmd.args].some((a) => /mcp-remote|oauth/i.test(String(a)));

// Asks each server (at most four at a time) what tools it has.
async function scanAll(servers) {
  const what = `Asking ${plural(servers.length, "server")} what they can do`;
  const spin = spinner(what);
  let done = 0;
  const queue = [...servers];
  const work = async () => {
    for (let s; (s = queue.shift()); ) {
      const cmd = inner(s.entry);
      if (cmd.remote) {
        if (s.signIn) s.skip = "needs you to sign in";
        else {
          try {
            s.tools = await listTools(cmd);
          } catch (e) {
            s.error = e.message;
          }
        }
      } else if (signsInOnStart(cmd)) s.skip = "signs in when your app starts it";
      else {
        try {
          s.tools = await listTools({ ...cmd, env: s.entry.env || {}, cwd: typeof s.entry.cwd === "string" ? s.entry.cwd : undefined });
        } catch (e) {
          s.error = e.code === "ENOENT" ? `couldn't find ${cmd.command}` : e.message;
        }
      }
      done++;
      spin.update(`${what}  ${c.dim(`${done}/${servers.length}`)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, servers.length) }, work));
  spin.stop();
  return done;
}

function report(servers) {
  const scanned = servers.filter((s) => s.tools);
  const changes = scanned.flatMap((s) => s.tools.filter((t) => t.kind === "change"));
  const money = changes.filter((t) => t.money).length;
  if (scanned.length) {
    say(`  ${c.bold(`Your agent can change things with ${plural(changes.length, "tool")}`)}${money ? c.bold(`, ${money} of them with money`) : ""}${c.bold(".")}`);
  } else say(`  ${c.bold("Couldn't ask your servers what they can do.")} Receipts will learn when your agent next uses them.`);
  say();
  const width = Math.max(...servers.map((s) => s.name.length)) + 3;
  const order = [...servers].sort((a, b) => (b.tools?.filter((t) => t.kind === "change").length ?? -1) - (a.tools?.filter((t) => t.kind === "change").length ?? -1));
  for (const s of order) {
    if (!s.tools) {
      say(`  ${pad(s.name, width)}${c.dim(s.skip ? `not checked: ${s.skip}` : `couldn't check (${s.error})`)}`);
      continue;
    }
    const ch = s.tools.filter((t) => t.kind === "change");
    const m = ch.filter((t) => t.money).length;
    if (!ch.length) {
      say(`  ${pad(s.name, width)}${c.dim(`only reads (${plural(s.tools.length, "tool")})`)}`);
      continue;
    }
    const top = [...ch].sort((a, b) => b.money - a.money || b.destructive - a.destructive).slice(0, 3);
    const names = top.map((t) => (t.money ? c.orange(humanTool(s.name, t.name).toLowerCase()) : humanTool(s.name, t.name).toLowerCase()));
    const more = ch.length > 3 ? c.dim(` +${ch.length - 3}`) : "";
    say(`  ${pad(s.name, width)}${names.join(c.dim(", "))}${more}${m ? c.dim(`  · ${m} with money`) : ""}`);
  }
  say();
}

// Names of every server Receipts is now in front of, for the hooks.
function recordProxied() {
  saveProxied(discover().flatMap((f) => (f.list || []).filter((s) => isWrapped(s.entry)).map((s) => s.name)));
}

export async function setup({ yes = false, scan = true, open = true, project = false, scanOnly = false, hooks = true } = {}) {
  say();
  say(`  ${c.bold("Receipts")}`);
  say(c.dim("  See every change your agent makes."));
  say();

  const found = discover();
  const broken = found.filter((f) => f.broken);
  const configs = found.filter((f) => !f.broken);
  for (const b of broken) say(c.orange(`  Couldn't read ${b.file.replace(os.homedir(), "~")}, so it's left as it is.`));

  // Coding agents whose own commands and file edits Receipts can record through a hook.
  const hookable = hooks ? findHookApps() : [];
  const hookTodo = hookable.filter((a) => a.readable && !a.on);

  if (!configs.length && !hookable.length) {
    say("  No agent apps with tool servers found on this computer.");
    say(c.dim("  Receipts looks in Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, Gemini CLI and Codex."));
    say();
    say(`  See what it looks like:  ${c.cyan("npx @aptrok/receipts open --demo")}`);
    say();
    return;
  }

  // One line per app.
  const appWidth = Math.max(...configs.map((f) => label(f).length), ...hookable.map((a) => a.app.length)) + 3;
  for (const f of configs) say(`  ${pad(label(f), appWidth)}${c.dim(f.list.map((s) => (s.why === "turned off" ? `${s.name} (off)` : s.name)).join(" · "))}`);
  for (const a of hookable.filter((a) => !configs.some((f) => f.app === a.app))) say(`  ${pad(a.app, appWidth)}${c.dim("no tool servers")}`);
  say();

  // The same server in two apps is asked once.
  const unique = new Map();
  for (const f of configs)
    for (const s of f.list) {
      if (s.why) continue;
      const k = s.name + "\n" + JSON.stringify(inner(s.entry));
      if (!unique.has(k)) unique.set(k, { name: s.name, entry: s.entry, apps: new Set() });
      unique.get(k).apps.add(f.app);
    }
  const servers = [...unique.values()];

  // Servers at a URL: does Receipts have what it needs to talk to them?
  await Promise.all(servers.map(async (s) => {
    const cmd = inner(s.entry);
    if (!cmd.remote) return;
    const r = remoteFrom(cmd.remote);
    s.url = r.url;
    const hasAuth = Object.keys(r.headers).some((h) => h.toLowerCase() === "authorization");
    if (!hasAuth && !loadAuth(r.url)?.tokens) s.signIn = await needsSignIn(r.url, r.headers);
  }));

  if (scan && servers.length) {
    await scanAll(servers);
    report(servers);
    for (const s of servers) if (s.tools) store.saveInventory(s.name, s.tools, { client: [...s.apps].join(", ") });
  }
  if (scanOnly) {
    const off = configs.flatMap((f) => f.list.filter((s) => !s.why && !s.wrapped)).length + hookTodo.length;
    say(off ? `  Add Receipts:  ${c.cyan("npx @aptrok/receipts")}` : `  ${tick} Receipts is on for all of them.`);
    say();
    return;
  }

  // Servers at a URL that need a sign-in: Receipts signs in itself, once, in the browser.
  const keyOf = (name, entry) => name + "\n" + JSON.stringify(inner(entry));
  const skipped = new Set();
  const signIns = servers.filter((s) => s.signIn && !isWrapped(s.entry));
  if (signIns.length && !scanOnly) {
    const names = list(signIns.map((s) => s.name));
    const go = process.stdin.isTTY && (yes || (await ask(`${names} ${signIns.length === 1 ? "needs" : "need"} a sign-in for Receipts to sit in front. Sign in now, in your browser?`, true)));
    if (go) say();
    for (const s of signIns) {
      if (!go) {
        skipped.add(keyOf(s.name, s.entry));
        continue;
      }
      try {
        await signIn(s.url, { wwwAuth: s.signIn.wwwAuth, log: (m) => say(c.dim("  " + m)) });
        say(`  ${tick} Signed in to ${s.name}.`);
      } catch (e) {
        say(c.orange(`  Couldn't sign in to ${s.name} (${e.message}), so it's left as it is.`));
        skipped.add(keyOf(s.name, s.entry));
      }
    }
    say();
  }
  const remote = [...new Set(signIns.filter((s) => skipped.has(keyOf(s.name, s.entry))).map((s) => s.name))];
  const sharedSkipped = project ? [] : configs.filter((f) => f.shared).flatMap((f) => f.list.filter((s) => !s.why && !s.wrapped));
  const readOnly = configs.filter((f) => f.readOnly && !f.shared).flatMap((f) => f.list.filter((s) => !s.why && !s.wrapped));
  const todo = configs
    .filter((f) => !f.readOnly && (project || !f.shared))
    .flatMap((f) => f.list.filter((s) => !s.why && !s.wrapped && !skipped.has(keyOf(s.name, s.entry))));
  const on = configs.flatMap((f) => f.list.filter((s) => s.wrapped));

  if (remote.length) say(c.dim(`  Left alone: ${list(remote)} (not signed in). Run setup again to sign in.`));
  if (sharedSkipped.length)
    say(c.dim(`  Left alone: ${plural(sharedSkipped.length, "server")} in this project's shared settings. Add --project to include them.`));
  if (readOnly.length) say(c.dim(`  Left alone: ${plural(readOnly.length, "server")} in a settings file Receipts won't rewrite (it has comments, or TOML it doesn't fully understand).`));
  if (remote.length || sharedSkipped.length || readOnly.length) say();

  const hookNames = list(hookTodo.map((a) => a.app));
  if (!todo.length && !hookTodo.length) {
    // Refresh older wraps and hooks so they use this version, then show the page.
    const run = installApp();
    if (on.length) applyAll(configs, (name, entry, cfg) => (isWrapped(entry) ? wrap(name, entry, run, cfg.format) : entry), { shared: true });
    installHooks(hookable.filter((a) => a.on), run);
    recordProxied();
    const what = [on.length && (on.length === 1 ? "your server" : `all ${plural(on.length, "server")}`), hookable.some((a) => a.on) && list(hookable.filter((a) => a.on).map((a) => a.app))].filter(Boolean);
    say(`  ${tick} Receipts is already on for ${list(what)}.`);
    say();
    if (open) return openPage();
    return;
  }

  if (!process.stdin.isTTY && !yes) {
    say(`  Nothing changed. Run ${c.cyan("npx @aptrok/receipts --yes")} to add it.`);
    say();
    return;
  }
  if (hookTodo.length) {
    say(`  ${hookNames} also ${hookTodo.length === 1 ? "runs" : "run"} commands and ${hookTodo.length === 1 ? "edits" : "edit"} files without a tool server.`);
    say(c.dim(`  Receipts can record those too, through ${hookTodo.length === 1 ? "the app's" : "each app's"} own hooks.`));
    say();
  }
  if (!yes) {
    const what = [todo.length && `in front of ${plural(todo.length, "server")}`, hookTodo.length && `to ${hookNames}`].filter(Boolean).join(" and ");
    const ok = await ask(`Add Receipts ${what}?`, true);
    say();
    if (!ok) {
      say(c.dim("  Nothing changed."));
      say();
      return;
    }
  }

  const run = installApp();
  const { apps } = applyAll(configs, (name, entry, cfg) => (skipped.has(keyOf(name, entry)) ? entry : wrap(name, entry, run, cfg.format)), { shared: project });
  const hooked = installHooks(hookTodo, run);
  recordProxied();
  for (const a of hooked) if (!apps.includes(a)) apps.push(a);
  const onFor = [(todo.length + on.length) && plural(todo.length + on.length, "server"), hooked.length && `what ${list(hooked)} ${hooked.length === 1 ? "does" : "do"} itself`].filter(Boolean);
  say(`  ${tick} Receipts is on for ${onFor.join(", and ")}.`);
  say(c.dim(`    Your old settings are saved next to each file as .receipts-backup.`));
  say(c.dim(`    To take it out again: npx @aptrok/receipts undo`));
  say();
  say(`  ${c.bold(`Restart ${list(apps)},`)} then use your agent as usual.`);
  say();
  if (open) return openPage();
}

async function openPage() {
  const { openViewer } = await import("./viewer.js");
  say(`  Your receipts appear here as they happen:`);
  openViewer({ intro: false });
}

export function undo() {
  say();
  const found = discover().filter((f) => !f.broken);
  const { changed, apps } = applyAll(found, (name, entry) => unwrap(entry), { shared: true });
  const unhooked = removeHooks(hookApps());
  saveProxied([]);
  for (const a of unhooked) if (!apps.includes(a)) apps.push(a);
  if (!changed && !unhooked.length) say("  Receipts isn't in front of any server. Nothing to undo.");
  else {
    const what = [changed && plural(changed, "server"), unhooked.length && `the hooks`].filter(Boolean).join(" and ");
    say(`  ${tick} Took Receipts out of ${what} in ${list(apps)}.`);
    say(`  ${c.bold("Restart " + list(apps) + ".")} ${c.dim(`Your receipts stay in ${store.prettyDir()}.`)}`);
  }
  say();
}
