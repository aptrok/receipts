// Example data for `receipts open --demo`: a support agent with Stripe, Zendesk and Slack. All made up.
import { classify } from "./classify.js";
import { callKey } from "./store.js";

export function demoData(now = Date.now()) {
  const at = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
  const events = [];
  let n = 0;
  const change = (minsAgo, server, tool, args, outcome = {}) => {
    const id = `r_demo${String(++n).padStart(4, "0")}`;
    const tags = classify(tool).tags;
    const key = callKey(server, tool, args);
    const base = { v: 1, id, server, tool, tags, args, key, client: "Claude" };
    if (outcome.blocked) {
      events.push({ ...base, t: at(minsAgo), phase: "blocked", repeatOf: outcome.blocked.id, repeatT: outcome.blocked.t });
      return null;
    }
    const t = at(minsAgo);
    events.push({ ...base, t, phase: "start" });
    const ms = outcome.ms || 640;
    events.push({
      v: 1, id, key, t: new Date(Date.parse(t) + ms).toISOString(), phase: "end", ms,
      status: outcome.error ? "error" : "ok",
      result: outcome.error ? undefined : outcome.result,
      amount: outcome.amount ? { value: outcome.amount, currency: "usd", minor: true } : undefined,
      error: outcome.error,
    });
    return { id, t };
  };
  const read = (minsAgo, server, tool) => events.push({ v: 1, t: at(minsAgo), phase: "read", server, tool, client: "Claude" });

  for (let i = 0; i < 38; i++)
    read(220 - i * 5, ["zendesk", "stripe", "slack"][i % 3], ["get_ticket", "retrieve_payment_intent", "get_history"][i % 3]);

  const refund = (id, amount) => `{"object":"refund","id":"${id}","amount":${amount},"currency":"usd","status":"succeeded"}`;
  change(1500, "stripe", "create_refund", { payment_intent: "pi_3QsL9kDm81Rx2a", amount: 2400 },
    { result: refund("re_3QsL9kDm81", 2400), amount: 2400 });
  change(1460, "zendesk", "update_ticket", { ticket_id: 4398, status: "solved" }, { result: "Ticket 4398 updated" });
  change(185, "stripe", "create_refund", { payment_intent: "pi_3QtA2bDm27Kq9c", amount: 1850 },
    { result: refund("re_3QtA2bDm27", 1850), amount: 1850, ms: 812 });
  change(184, "slack", "post_message", { channel: "#support-log", text: "Refunded $18.50 on order 4471" }, { result: "Message posted" });
  const first = change(131, "stripe", "create_refund", { payment_intent: "pi_3QtF7xDm55Lw4e", amount: 6499 },
    { result: refund("re_3QtF7xDm55", 6499), amount: 6499, ms: 31240 });
  change(130, "stripe", "create_refund", { payment_intent: "pi_3QtF7xDm55Lw4e", amount: 6499 }, { blocked: first });
  change(96, "zendesk", "update_ticket", { ticket_id: 4471, status: "solved" }, { result: "Ticket 4471 updated" });
  change(74, "stripe", "create_coupon", { percent_off: 15, duration: "once", name: "Sorry for the wait" }, { result: "Coupon created" });
  change(52, "zendesk", "add_comment", { ticket_id: 4480, body: "We've cancelled your plan as asked." }, { result: "Comment added" });
  change(51, "stripe", "cancel_subscription", { subscription: "sub_1QtJ0qDm90Hs3f" }, { result: "Subscription canceled" });
  change(23, "slack", "post_message", { channel: "#billing", text: "Plan cancelled for ticket 4480" }, { error: "channel_not_found" });
  change(6, "stripe", "create_refund", { payment_intent: "pi_3QtR4mDm12Pz8u", amount: 900 },
    { result: refund("re_3QtR4mDm12", 900), amount: 900 });

  const tools = (list) => list.map((name) => classify(name));
  const updated = at(240);
  const inventory = {
    servers: {
      stripe: {
        client: "Claude", updated,
        tools: tools(["create_refund", "create_coupon", "cancel_subscription", "update_subscription", "create_payment_link",
          "create_invoice", "finalize_invoice", "create_customer", "list_customers", "retrieve_balance",
          "list_payment_intents", "search_documentation"]),
      },
      zendesk: {
        client: "Claude", updated,
        tools: tools(["update_ticket", "create_ticket", "add_comment", "delete_ticket", "get_ticket", "search_tickets"]),
      },
      slack: { client: "Claude", updated, tools: tools(["post_message", "add_reaction", "list_channels", "get_history"]) },
    },
  };
  return { events, inventory };
}
