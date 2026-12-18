import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseCodex, writeCodex } from "../src/codex.js";
import { discover, applyAll, wrap, unwrap, isWrapped, inner } from "../src/configs.js";
import { tmp } from "./helpers.js";

const CONFIG = `# my Codex settings
model = "gpt-5"

[mcp_servers.stripe]
command = "npx"
args = [
  "-y",
  "@stripe/mcp", # pinned later
]
startup_timeout_sec = 20

[mcp_servers.stripe.env]
STRIPE_SECRET_KEY = "sk_test_123"

[mcp_servers."linear"]
url = 'https://mcp.linear.app/mcp'
bearer_token_env_var = "LINEAR_TOKEN"
enabled_tools = ["create_issue", "list_issues"]

[profiles.fast]
model = "gpt-5-mini"
`;

const run = { command: "/usr/bin/node", args: ["/home/me/.aptrok/receipts/app/bin/receipts.js"] };

test("reads Codex's servers, with multi-line arrays, quoted names and sub-tables", () => {
  const { servers, unsupported } = parseCodex(CONFIG);
  assert.equal(unsupported, null);
  assert.deepEqual(servers.stripe.entry, {
    command: "npx", args: ["-y", "@stripe/mcp"], startup_timeout_sec: 20, env: { STRIPE_SECRET_KEY: "sk_test_123" },
  });
  assert.deepEqual(servers.linear.entry, {
    url: "https://mcp.linear.app/mcp", bearer_token_env_var: "LINEAR_TOKEN", enabled_tools: ["create_issue", "list_issues"],
  });
});

test("wraps a local and a URL server in config.toml, keeps the rest, and undo puts the settings back", () => {
  const home = tmp(), cwd = tmp();
  fs.mkdirSync(path.join(home, ".codex"));
  const file = path.join(home, ".codex", "config.toml");
  fs.writeFileSync(file, CONFIG);
  const found = discover({ home, cwd, platform: "linux", env: {} });
  const codex = found.find((f) => f.app === "Codex");
  assert.deepEqual(codex.list.map((s) => s.name), ["stripe", "linear"]);

  const { changed } = applyAll(found, (name, e, c) => wrap(name, e, run, c.format));
  assert.equal(changed, 2);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^# my Codex settings\nmodel = "gpt-5"\n/, "the top of the file is untouched");
  assert.match(text, /\[profiles\.fast\]\nmodel = "gpt-5-mini"\n$/, "other tables are untouched");
  assert.match(text, /\[mcp_servers\.stripe\.env\]\nSTRIPE_SECRET_KEY = "sk_test_123"/, "the env sub-table stays");

  const after = parseCodex(text).servers;
  assert.ok(isWrapped(after.stripe.entry));
  assert.deepEqual(inner(after.stripe.entry), { command: "npx", args: ["-y", "@stripe/mcp"] });
  assert.equal(after.stripe.entry.startup_timeout_sec, 20);
  const linear = after.linear.entry;
  assert.ok(isWrapped(linear));
  assert.deepEqual(linear.enabled_tools, ["create_issue", "list_issues"], "Codex's own keys stay on the table");
  assert.deepEqual(linear.env_vars, ["LINEAR_TOKEN"], "the token's variable is passed through to Receipts");
  assert.equal(linear.url, undefined);
  assert.deepEqual(inner(linear).remote, { url: "https://mcp.linear.app/mcp", bearer_token_env_var: "LINEAR_TOKEN" });

  applyAll(discover({ home, cwd, platform: "linux", env: {} }), (name, e) => unwrap(e), { shared: true });
  const back = parseCodex(fs.readFileSync(file, "utf8"));
  assert.deepEqual(back.servers.stripe.entry, parseCodex(CONFIG).servers.stripe.entry);
  assert.deepEqual(back.servers.linear.entry, parseCodex(CONFIG).servers.linear.entry);
  assert.equal(fs.readFileSync(file + ".receipts-backup", "utf8"), CONFIG, "a backup of the first version is kept");
});

test("leaves a config.toml it doesn't fully understand alone", () => {
  const odd = `[mcp_servers.a]\ncommand = """\nnpx\n"""\n`;
  assert.ok(parseCodex(odd).unsupported);
  assert.throws(() => writeCodex(odd, {}));
  const inline = `[mcp_servers]\na = { command = "npx" }\n`;
  assert.ok(parseCodex(inline).unsupported);
});

test("strings survive the round trip, quotes and all", () => {
  const src = `[mcp_servers.x]\ncommand = "C:\\\\Tools\\\\mcp.exe"\nargs = ['--name', "say \\"hi\\"", "caf\\u00e9"]\n`;
  const entry = parseCodex(src).servers.x.entry;
  assert.deepEqual(entry, { command: "C:\\Tools\\mcp.exe", args: ["--name", 'say "hi"', "café"] });
  const wrapped = writeCodex(src, { x: wrap("x", entry, run, "toml") });
  assert.deepEqual(inner(parseCodex(wrapped).servers.x.entry), { command: "C:\\Tools\\mcp.exe", args: ["--name", 'say "hi"', "café"] });
});
