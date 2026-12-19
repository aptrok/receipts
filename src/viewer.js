// `receipts open`: a page on this computer that shows every change as it happens.
import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import * as store from "./store.js";
import { humanTool, details, amountOf } from "./describe.js";
import { demoData } from "./demo.js";
import { c, say } from "./term.js";

const PAGE = new URL("./viewer.html", import.meta.url);

export function payload(range, demo, hosted = false) {
  const src = demo ? demoData() : null;
  const events = demo ? src.events : store.readEvents(range);
  const { list, reads } = store.receipts(events);
  const byId = new Map(list.map((r) => [r.id, r]));
  for (const r of list) if (r.status === "blocked" && !r.amount && byId.get(r.repeatOf)?.amount) r.amount = byId.get(r.repeatOf).amount;
  return {
    demo: !!demo,
    hosted,
    dir: store.prettyDir(),
    range,
    now: new Date().toISOString(),
    reads,
    receipts: list.slice(0, 5000).map((r) => {
      const server = r.server || "", tool = r.tool || "";
      return {
        ...r,
        title: humanTool(server, tool),
        details: details(server, tool, r.args, { amount: false }),
        money: r.tags?.includes("money") ? amountOf(server, tool, r.args, r.amount) : null,
      };
    }),
    inventory: demo ? src.inventory : store.inventory(),
    allowed: demo ? {} : store.allowances(),
  };
}

const csvCell = (v) => {
  const s = v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  return /^[=+\-@\t\r]/.test(s) ? `"'${s.replace(/"/g, '""')}"` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function csv(range, demo) {
  const p = payload(range, demo);
  const rows = [["time", "server", "tool", "status", "summary", "amount", "currency", "app", "arguments", "result", "error", "receipt"]];
  for (const r of p.receipts)
    rows.push([
      r.t, r.server, r.tool, r.status === "blocked" ? "stopped" : r.status, [r.title, ...r.details].join(" · "),
      r.money ? r.money.value : "", r.money ? r.money.currency : "", r.client, r.args, r.result, r.error, r.id,
    ]);
  return rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

// The page's routes. `local` limits it to this computer; `receipts serve` puts its own sign-in in front instead.
export function viewerHandler({ demo = false, local = true } = {}) {
  return (req, res) => {
    const host = req.headers.host || "";
    const url = new URL(req.url, "http://localhost");
    const showDemo = demo || url.searchParams.get("demo") === "1";
    const send = (code, type, body, headers = {}) => {
      res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Receipts": showDemo ? "demo" : "live", ...headers });
      res.end(body);
    };
    // Only answer this computer: refuse other host names (DNS rebinding) and other sites' requests.
    if (local && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, "text/plain", "Forbidden");
    const range = Math.max(0, Math.min(3650, parseInt(url.searchParams.get("range") ?? "1", 10) || 0));

    if (req.method === "GET" && url.pathname === "/") {
      return send(200, "text/html; charset=utf-8", fs.readFileSync(PAGE, "utf8"), {
        "Content-Security-Policy": "default-src 'none'; connect-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        "Referrer-Policy": "no-referrer",
      });
    }
    if (req.method === "GET" && url.pathname === "/api/data")
      return send(200, "application/json", JSON.stringify(payload(range, showDemo, !local)));
    if (req.method === "GET" && url.pathname === "/export.csv")
      return send(200, "text/csv; charset=utf-8", csv(range, showDemo), {
        "Content-Disposition": `attachment; filename="receipts-${store.dayName()}.csv"`,
      });
    if (req.method === "POST" && url.pathname === "/api/allow") {
      const origin = req.headers.origin;
      const sameSite = !origin || origin === `http://${host}` || origin === `https://${host}`;
      if (!sameSite || !/^application\/json/.test(req.headers["content-type"] || ""))
        return send(403, "application/json", '{"ok":false}');
      let body = "";
      req.on("data", (d) => {
        if (body.length < 4096) body += d;
      });
      req.on("end", () => {
        try {
          const { key } = JSON.parse(body || "{}");
          if (typeof key !== "string" || !/^[a-f0-9]{16}$/.test(key)) throw new Error("bad key");
          if (!showDemo) store.allow(key, 30);
          send(200, "application/json", JSON.stringify({ ok: true, until: new Date(Date.now() + 30 * 60000).toISOString() }));
        } catch {
          send(400, "application/json", '{"ok":false}');
        }
      });
      return;
    }
    send(404, "text/plain", "Not found");
  };
}

export function createViewer({ demo = false } = {}) {
  return http.createServer(viewerHandler({ demo }));
}

// Is a Receipts page of the same kind already answering on this port?
export function pageAt(port, demo) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/data", timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.headers["x-receipts"] === (demo ? "demo" : "live"));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

export function openViewer({ demo = false, port = 4545, open = true, intro } = {}) {
  const server = createViewer({ demo });
  let tries = 0;
  server.on("error", async (e) => {
    if (e.code === "EADDRINUSE" && (await pageAt(port, demo))) {
      // Running `open` again reopens the page that's already running instead of starting a second one.
      const url = `http://127.0.0.1:${port}`;
      say();
      say(`  ${c.bold("Receipts")} is already open at ${c.cyan(url)}`);
      say();
      if (open) openBrowser(url);
      return;
    }
    if (e.code === "EADDRINUSE" && tries++ < 20) server.listen(++port, "127.0.0.1");
    else {
      say(c.red(`  Couldn't start the page: ${e.message}`));
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${server.address().port}${demo ? "" : ""}`;
    if (intro !== false) {
      say();
      say(`  ${c.bold("Receipts")}${demo ? c.dim("  · example data") : ""}  ${c.cyan(url)}`);
    } else say(`  ${c.cyan(url)}`);
    say(c.dim("  Leave this running to keep the page live. Ctrl+C to stop."));
    say();
    if (open) openBrowser(url);
  });
  return server;
}
