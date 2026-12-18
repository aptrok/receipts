// Turns a tool call into a short line a person can read: "Create refund · $5.00 · pi_3QxY…".
import { tokens } from "./classify.js";

const ZERO_DECIMAL = new Set("bif clp djf gnf jpy kmf krw mga pyg rwf ugx vnd vuv xaf xof xpf".split(" "));
const SYMBOL = { usd: "$", gbp: "£", eur: "€", jpy: "¥", cad: "CA$", aud: "A$", inr: "₹", chf: "CHF ", sek: "SEK " };

export function humanTool(server, tool) {
  let t = tokens(tool);
  const s = tokens(server);
  while (t.length > 1 && s.includes(t[0])) t = t.slice(1); // "stripe_create_refund" on server "stripe"
  const text = t.join(" ");
  return text ? text[0].toUpperCase() + text.slice(1) : String(tool);
}

// How much money a call moved, in major units ("18.50"), from the server's answer if it said, else from the request.
// `known` is { value, currency, minor } taken from a Stripe-shaped answer.
export function amountOf(server, tool, args, known) {
  if (known && typeof known.value === "number") {
    const cur = String(known.currency || "").toLowerCase();
    return { value: known.minor && !ZERO_DECIMAL.has(cur) ? known.value / 100 : known.value, currency: cur };
  }
  // Agents sometimes send numbers as text ("500"), when the tool doesn't say it wants a number.
  const raw = args && (typeof args.amount === "string" && /^\d+(\.\d+)?$/.test(args.amount.trim()) ? Number(args.amount) : args.amount);
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  args = { ...args, amount: raw };
  const cur = String(args.currency || "").toLowerCase();
  const minor = /stripe/i.test(server) || /stripe/i.test(tool); // Stripe counts in cents
  return { value: minor && !ZERO_DECIMAL.has(cur) ? args.amount / 100 : args.amount, currency: cur };
}

export function formatAmount({ value, currency }) {
  const cur = String(currency || "").toLowerCase();
  const decimals = ZERO_DECIMAL.has(cur) ? 0 : Number.isInteger(value) && !cur ? 0 : 2;
  const num = value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  if (!cur) return num;
  return SYMBOL[cur] ? SYMBOL[cur] + num : `${num} ${cur.toUpperCase()}`;
}

const PRIORITY = [
  "payment_intent", "charge", "customer", "invoice", "subscription", "order", "order_id",
  "command", "to", "recipient", "email", "channel", "channel_id", "subject", "title", "name", "path", "file", "url",
  "repo", "repository", "issue_number", "pull_number", "ticket_id", "id",
];

const short = (v) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (/^[a-z]{2,6}_[A-Za-z0-9]{12,}$/.test(s)) return s.slice(0, s.indexOf("_") + 7) + "…"; // pi_3QxYz1…
  return s.length > 32 ? s.slice(0, 31) + "…" : s;
};

// Up to two details that tell this call apart, plus the amount when asked for.
export function details(server, tool, args, { amount = true, known } = {}) {
  const out = [];
  const a = amount ? amountOf(server, tool, args, known) : null;
  if (a) out.push(formatAmount(a));
  if (!args || typeof args !== "object") return out;
  const max = out.length + 2;
  for (const k of PRIORITY) {
    if (out.length >= max) break;
    const v = args[k];
    if (v === undefined || v === null || v === "" || typeof v === "object") continue;
    out.push(k === "subject" || k === "title" ? `“${short(v)}”` : short(v));
  }
  return out;
}

export function sentence(r) {
  const known = r.tags?.includes("money") ? r.amount : undefined;
  return [humanTool(r.server || "", r.tool || ""), ...details(r.server || "", r.tool || "", r.args, { known })].join(" · ");
}

export function ago(t, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(t)) / 1000));
  if (s < 60) return s <= 1 ? "a second ago" : `${s} seconds ago`;
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "a minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  return h === 1 ? "an hour ago" : `${h} hours ago`;
}

const CLIENTS = [
  [/claude-code|claude code/i, "Claude Code"],
  [/claude/i, "Claude"],
  [/cursor/i, "Cursor"],
  [/windsurf|codeium/i, "Windsurf"],
  [/visual studio code|vscode|copilot/i, "VS Code"],
  [/gemini/i, "Gemini CLI"],
  [/codex/i, "Codex"],
  [/chatgpt|openai/i, "ChatGPT"],
];

export function friendlyClient(name) {
  if (!name) return "";
  for (const [re, label] of CLIENTS) if (re.test(name)) return label;
  return String(name).slice(0, 40);
}
