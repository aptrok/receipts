// `receipts log`: the same receipts, in the terminal.
import * as store from "./store.js";
import { sentence } from "./describe.js";
import { c, say, pad } from "./term.js";

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const two = (n) => String(n).padStart(2, "0");
const MONTH = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

const STATUS = {
  ok: () => c.green("✓"),
  error: () => c.red("Failed"),
  blocked: () => c.orange("Stopped"),
  pending: () => c.dim("Running"),
  unknown: () => c.dim("No answer"),
};

export function log({ days = 1, limit = 60 } = {}) {
  const { list, reads } = store.receipts(store.readEvents(days));
  const stopped = list.filter((r) => r.status === "blocked").length;
  const changes = list.length - stopped;
  const when = days === 1 ? "Today" : days > 1 ? `Last ${days} days` : "Everything";
  say();
  say(`  ${c.bold(when)}${c.dim(` · ${plural(changes, "change")} · ${stopped} stopped · ${plural(reads, "read")}`)}`);
  say();
  if (!list.length) {
    say(c.dim(`  No changes yet. They appear here as your agent makes them.`));
    say();
    return;
  }
  const rows = list.slice(0, limit).reverse();
  const width = Math.max(...rows.map((r) => (r.server || "").length)) + 2;
  for (const r of rows) {
    const d = new Date(r.t);
    const time = `${days === 1 ? "" : `${MONTH[d.getMonth()]} ${two(d.getDate())}  `}${two(d.getHours())}:${two(d.getMinutes())}`;
    const status = (STATUS[r.status] || STATUS.unknown)();
    say(`  ${c.dim(time)}  ${pad(c.dim(r.server || ""), width)}${sentence(r)}  ${status}`);
  }
  if (list.length > limit) say(c.dim(`\n  ${list.length - limit} older not shown. See them all: npx @aptrok/receipts open`));
  say();
}
