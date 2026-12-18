# Receipts

Know what your AI agent can change, and what it did. One command shows which of its tools can move money or delete things. Then every change it makes gets a plain receipt, and exact repeats, like the same refund twice, are stopped.

```bash
npx @aptrok/receipts
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aptrok/receipts/main/docs/receipts-dark.png">
  <img alt="The Receipts page: today's changes, money moved, and a refund stopped before it ran twice" src="https://raw.githubusercontent.com/aptrok/receipts/main/docs/receipts-light.png">
</picture>

<sub>Example data. Try it with `npx @aptrok/receipts open --demo`.</sub>

## What it does

One command finds the agent apps on your computer (Claude Desktop, Claude Code, Codex, Cursor, Windsurf, VS Code and Gemini CLI), asks each tool server what it can do, and tells you:

```
Your agent can change things with 23 tools, 6 of them with money.
```

Say yes and Receipts sits in front of each server, local or at a URL. From then on:

- **Every change gets a receipt.** Refunds, emails, tickets, commits: what was asked, what came back, when, and from which app. Reads are counted, not listed.
- **Coding agents' own work too.** Claude Code, Codex and Gemini CLI also run commands and edit files without a tool server. Receipts records those through each app's own hooks: `git push`, `npm publish`, which files changed.
- **Repeats are stopped.** If your agent repeats a call that already went through (same tool, same details, within 10 minutes), Receipts answers for the server and tells the agent it was already done. A refund goes out once. You can allow a repeat with one click.
- **You can see what your agent could change.** Every tool, sorted into money, deletes and other changes, from each server's own list.

Open the page any time with `npx @aptrok/receipts open`.

## How it works

```
agent app  ──▶  receipts  ──▶  tool server (a local process, or a URL)
```

Receipts is a small pass-through between the app and each MCP server. Messages go through unchanged. It writes one line per change to a file in `~/.aptrok/receipts`.

- **Nothing leaves your computer.** No account, no telemetry. Receipts only talks to the tool servers your apps already use, and the page only answers on 127.0.0.1.
- **Servers at a URL.** Receipts speaks Streamable HTTP, and falls back to the older HTTP+SSE. A server that signs in with OAuth asks you to sign in once more, for Receipts, in your browser during setup; the token stays in `~/.aptrok/receipts/auth`, readable only by you. Headers in your app's settings (`Bearer ${MY_KEY}` and the like) keep working.
- **Commands and file edits.** Setup adds a hook to Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`) and Gemini CLI (`~/.gemini/settings.json`). After each tool call the app tells Receipts what ran; commands that only look (`ls`, `git status`, `cat`) are counted as reads. Secrets inside commands, like bearer tokens and API keys, are masked. Your own hooks are kept.
- **Changes vs reads.** It uses the server's `readOnlyHint` when the server sets one, and the tool's name otherwise (`get_`, `list_`, `search_` and similar are reads).
- **Which repeats it stops.** Calls that would happen twice if repeated: create, send, post, refund, charge, pay and similar, unless the server marks the tool idempotent. Updates, deletes, clicks and commands are never stopped. A call that failed can always be retried.
- **Secrets stay out.** Arguments named like keys, tokens, passwords or card numbers are masked before anything is written. Long values are cut.
- **It never gets in the way.** If Receipts can't write a receipt, the call still goes through.
- **It starts fast.** Set up keeps a copy of Receipts in `~/.aptrok/receipts/app` and starts it with your Node, so apps don't wait on npx or the network when they start a server.

## Commands

| | |
|---|---|
| `npx @aptrok/receipts` | Set up. Add `--yes` to skip the question, `--no-scan` to skip asking the servers, `--no-hooks` to leave the apps' hooks alone, `--project` to include shared project settings such as `.mcp.json`. |
| `npx @aptrok/receipts open` | The page, at 127.0.0.1:4545. Add `--demo` for example data. |
| `npx @aptrok/receipts log` | Today's changes in the terminal. `--days 7` for the week. |
| `npx @aptrok/receipts scan` | What your agent can change. Changes nothing. |
| `npx @aptrok/receipts undo` | Take Receipts out of every app, hooks included. |
| `npx @aptrok/receipts signin <url>` | Sign in to a server at a URL for Receipts, again. |
| `npx @aptrok/receipts serve` | Run Receipts as a server, for agents in the cloud. See below. |

### Any other MCP client

Put Receipts in front of the server's own command:

```json
{
  "command": "npx",
  "args": ["-y", "@aptrok/receipts", "run", "--name", "stripe", "--", "npx", "-y", "@stripe/mcp", "--tools=all"]
}
```

Or for a server at a URL:

```json
{
  "command": "npx",
  "args": ["-y", "@aptrok/receipts", "run", "--name", "linear", "--url", "https://mcp.linear.app/mcp"]
}
```

`run` takes `--window 30m` to change how long repeats are stopped (default 10 minutes), `--allow-repeats` to record without stopping anything, and `--header "Name: value"` for a server at a URL.

## Run it on your own server

Agents in the cloud (claude.ai, ChatGPT, Codex in the cloud, your own agents) can't reach a process on your laptop. `receipts serve` runs Receipts on a server you control instead: each tool server gets its own address, and agents connect there.

```
cloud agent  ──▶  https://receipts.example.com/mcp/stripe  ──▶  Stripe's MCP server
```

Write the servers in `receipts.json`, in the same shape as your app's settings (see [`receipts.example.json`](receipts.example.json)), then:

```bash
docker build -t receipts .
docker run -d -p 8080:8080 \
  -e RECEIPTS_TOKEN=a-long-random-key \
  -v $PWD/receipts.json:/config/receipts.json:ro \
  -v receipts-data:/data \
  receipts
```

Or without Docker: `RECEIPTS_TOKEN=... npx @aptrok/receipts serve --host 0.0.0.0 --port 8080`.

- **Connect an agent** to `https://<your server>/mcp/<name>` with the header `Authorization: Bearer <key>`. Apps that only take a URL can use `https://<your server>/mcp/<name>?key=<key>`; treat that URL as a secret.
- **The page** is at `https://<your server>/?key=<key>`, and remembers you for a day.
- **Repeats are stopped across every agent and session** that uses the server, not just within one.
- **Put it behind HTTPS** (a reverse proxy or your platform's load balancer). Without a key it only listens on 127.0.0.1.
- **Servers at a URL that use OAuth**: sign in on your own computer with `RECEIPTS_DIR=./data npx @aptrok/receipts signin <url>`, then copy `./data/auth` into the server's `/data`. Tokens refresh themselves from there.
- Your tool servers' keys live on your server, in `receipts.json` and the environment. Receipts sends nothing anywhere else.

## Your settings

Set up saves a copy of each settings file next to it as `.receipts-backup` before the first change, and `undo` puts every server and hook back as it was. (In Codex's TOML, `undo` puts back the same settings; a comment inside a server's `args` may not survive, which is why the backup is kept.) Quit Claude Code before you run setup or `undo`: while it runs, it can write its old settings back. Running setup again is safe. Settings files with comments, and project files you share with others, are left alone unless you ask. Run `undo` before you delete `~/.aptrok`.

## Limits

- A repeat is the same tool with the same details. If the agent changes a detail, it goes through.
- Receipts records what the server answered. It doesn't check that the change happened in the other system.
- Hooks record commands and edits after they run; only calls through Receipts can be stopped.
- An agent in the cloud is only seen through the tool servers it reaches via `receipts serve`. Its own built-in actions (browsing, code it runs in the vendor's sandbox) never pass through Receipts.
- Connectors you add inside claude.ai or ChatGPT go straight from the vendor to the server. Add your `receipts serve` address as the connector instead to see them. In Claude Code, the hook still records their calls.
- Cursor's hooks aren't supported yet. Its tool servers are.
- Codex: servers that sign in through ChatGPT (`auth = "chatgpt"`) or a header helper are left alone, and so are config files with TOML Receipts doesn't fully understand.

## Requirements

Node 18 or later. macOS and Linux are tested. Windows support is written but not yet tested.

---

MIT licence. Made by [Aptrok](https://aptrok.com).
