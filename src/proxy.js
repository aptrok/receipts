// `receipts run`: sits between an agent app and one tool server. The app talks to Receipts over
// stdio; Receipts talks to the server as a local process, or at its URL. Every message passes
// through unchanged, except an exact repeat of a call that already went through.
import { createTap } from "./tap.js";
import { stdioUpstream, httpUpstream, spawnServer, lines } from "./upstream.js";
import { authFor } from "./oauth.js";

export { spawnServer, lines };
export { amountFromResult, stopMessage } from "./tap.js";

// What an app's settings say about a server at a URL, in any of the shapes apps use.
export function remoteFrom(entry) {
  const url = entry.httpUrl || entry.serverUrl || entry.url;
  const headers = { ...(entry.headers || entry.http_headers || {}) };
  if (entry.bearer_token_env_var && process.env[entry.bearer_token_env_var])
    headers.Authorization = `Bearer ${process.env[entry.bearer_token_env_var]}`;
  for (const [h, v] of Object.entries(entry.env_http_headers || {})) if (process.env[v]) headers[h] = process.env[v];
  // "auto" tries Streamable HTTP and falls back to the older HTTP+SSE, which covers apps that don't say.
  const transport = entry.type === "sse" ? "sse" : "auto";
  return { url, headers, transport };
}

export function runProxy({ name, command, args, remote, windowMs = 10 * 60 * 1000, guard = true }) {
  const tap = createTap({ name, windowMs, guard });
  const log = (s) => process.stderr.write(`receipts: ${s}\n`);
  let server;
  if (remote) {
    const { url, headers, transport } = remoteFrom(remote);
    if (!url) {
      log(`no URL for ${name}`);
      process.exit(2);
    }
    // A server signed in with a header from the app's settings doesn't need ours.
    const auth = Object.keys(headers).some((h) => h.toLowerCase() === "authorization") ? undefined : authFor(url, { log });
    server = httpUpstream({ url, headers, transport, auth });
  } else server = stdioUpstream({ command, args });

  const toClient = (line) => process.stdout.write(line + "\n");
  server.onMessage((msg, raw) => {
    tap.fromServer(msg);
    toClient(raw);
  });

  lines(process.stdin, (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return server.send(line);
    }
    const answer = tap.fromClient(msg);
    if (answer) return toClient(JSON.stringify(answer));
    server.send(remote ? msg : line);
  });

  // A local server exits when its stdin ends, and we follow; a URL session is ended, then we exit.
  const quit = () => Promise.resolve(server.close()).then(() => process.exit(0));
  process.stdin.on("end", () => (remote ? quit() : server.end()));
  process.stdout.on("error", () => (remote ? quit() : server.close()));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => (remote ? quit() : server.close(sig)));
  server.onError((err) => log(`couldn't start ${command}: ${err.message}`));
  if (!remote) server.onClose((code) => process.exit(code ?? 0));
  else server.onClose(() => setTimeout(() => process.exit(0), 1500).unref());
}
