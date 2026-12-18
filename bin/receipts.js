#!/usr/bin/env node
// Receipts: see every change your agent makes. https://aptrok.com/receipts
import fs from "node:fs";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);

function help() {
  const w = (s) => process.stdout.write(s + "\n");
  w("");
  w("  Receipts · see every change your agent makes");
  w("");
  w("  npx @aptrok/receipts          set up: find your agent apps and add Receipts");
  w("  npx @aptrok/receipts open     see your receipts (add --demo for example data)");
  w("  npx @aptrok/receipts log      today's changes, here in the terminal (--days 7)");
  w("  npx @aptrok/receipts scan     what your agent can change, without setting up");
  w("  npx @aptrok/receipts undo     take Receipts out of your apps");
  w("  npx @aptrok/receipts serve    run it as a server for agents in the cloud (see the README)");
  w("");
  w("  https://aptrok.com/receipts");
  w("");
}

function duration(s) {
  const m = /^(\d+)(s|m|h)?$/.exec(String(s || ""));
  if (!m) return null;
  return Number(m[1]) * { s: 1000, m: 60000, h: 3600000 }[m[2] || "m"];
}

async function run(args) {
  // Everything printed here goes to stderr: stdout belongs to the agent app.
  const sep = args.indexOf("--");
  const own = sep >= 0 ? args.slice(0, sep) : args;
  const target = sep >= 0 ? args.slice(sep + 1) : [];
  const opt = (name) => {
    const i = own.indexOf(name);
    return i >= 0 ? own[i + 1] : undefined;
  };
  // A server at a URL: --remote (setup keeps the app's settings in RECEIPTS_REMOTE), or --url by hand.
  let remote;
  if (own.includes("--remote")) {
    try {
      remote = JSON.parse(process.env.RECEIPTS_REMOTE || "");
    } catch {
      process.stderr.write("receipts run --remote: RECEIPTS_REMOTE should hold the server's settings as JSON\n");
      process.exit(2);
    }
  } else if (opt("--url")) {
    const headers = {};
    own.forEach((a, i) => {
      if (a === "--header" && own[i + 1]) {
        const c = own[i + 1].indexOf(":");
        if (c > 0) headers[own[i + 1].slice(0, c).trim()] = own[i + 1].slice(c + 1).trim();
      }
    });
    remote = { url: opt("--url"), headers, ...(opt("--transport") === "sse" ? { type: "sse" } : {}) };
  }
  if (!target.length && !remote) {
    process.stderr.write("receipts run: put the server's own command after --, or give its --url, e.g.\n  receipts run --name stripe -- npx -y @stripe/mcp\n  receipts run --name linear --url https://mcp.linear.app/mcp\n");
    process.exit(2);
  }
  const windowMs = opt("--window") ? duration(opt("--window")) : 10 * 60 * 1000;
  if (windowMs === null) {
    process.stderr.write("receipts run: --window takes a time like 30s, 10m or 1h\n");
    process.exit(2);
  }
  const { runProxy } = await import("../src/proxy.js");
  runProxy({
    name: opt("--name") || (remote ? new URL(remote.url || remote.httpUrl || remote.serverUrl).hostname : target[target.length - 1].split(/[\\/]/).pop()),
    command: target[0],
    args: target.slice(1),
    remote,
    windowMs,
    guard: !own.includes("--allow-repeats"),
  });
}

const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "";
const rest = cmd ? argv.slice(1) : argv;

if (flag("--version") || flag("-v")) process.stdout.write(VERSION + "\n");
else if (cmd === "run") await run(rest);
else if (cmd === "serve") {
  const { serve, defaultConfig } = await import("../src/serve.js");
  const opt = (n) => (rest.indexOf(n) >= 0 ? rest[rest.indexOf(n) + 1] : undefined);
  serve({
    config: opt("--config") || defaultConfig(),
    port: Number(opt("--port") || process.env.PORT || 8080),
    host: opt("--host") || process.env.HOST || "127.0.0.1",
  });
} else if (cmd === "hook") {
  const { runHook } = await import("../src/hooks.js");
  await runHook(rest[0] || "");
}
else if (cmd === "signin" || cmd === "login") {
  const { signIn, forget } = await import("../src/oauth.js");
  const url = rest.find((a) => /^https?:\/\//.test(a));
  if (!url) {
    process.stdout.write("\n  receipts signin <url>   sign in to a tool server at a URL, for Receipts to use\n\n");
    process.exitCode = 2;
  } else {
    if (rest.includes("--again")) forget(url);
    try {
      await signIn(url, { log: (m) => process.stdout.write(`\n  ${m}\n`) });
      process.stdout.write(`\n  Signed in to ${new URL(url).host}.\n\n`);
    } catch (e) {
      process.stdout.write(`\n  Couldn't sign in: ${e.message}\n\n`);
      process.exitCode = 1;
    }
  }
}
else if (cmd === "help" || flag("--help") || flag("-h")) help();
else if (cmd === "open" || cmd === "view") {
  const { openViewer } = await import("../src/viewer.js");
  const i = rest.indexOf("--port");
  openViewer({ demo: rest.includes("--demo"), port: i >= 0 ? Number(rest[i + 1]) || 4545 : 4545, open: !rest.includes("--no-open") });
} else if (cmd === "log") {
  const { log } = await import("../src/log.js");
  const i = rest.indexOf("--days");
  log({ days: i >= 0 ? Math.max(0, parseInt(rest[i + 1], 10) || 0) : 1 });
} else if (cmd === "undo" || cmd === "uninstall" || cmd === "remove") {
  const { undo } = await import("../src/setup.js");
  undo();
} else if (cmd === "scan") {
  const { setup } = await import("../src/setup.js");
  await setup({ scanOnly: true });
} else if (cmd === "" || cmd === "setup" || cmd === "init") {
  const { setup } = await import("../src/setup.js");
  await setup({
    yes: rest.includes("--yes") || rest.includes("-y"),
    scan: !rest.includes("--no-scan"),
    open: !rest.includes("--no-open"),
    project: rest.includes("--project"),
    hooks: !rest.includes("--no-hooks"),
  });
} else {
  process.stdout.write(`\n  Receipts doesn't know "${cmd}".\n`);
  help();
  process.exitCode = 2;
}
