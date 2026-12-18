#!/usr/bin/env node
// A tiny MCP tool server for tests. Answers initialize, tools/list and tools/call over stdio.
// Every successful call returns a Stripe-shaped refund that includes how many calls it has served.
import readline from "node:readline";

const tools = [
  { name: "create_refund", description: "Refund a payment", inputSchema: { type: "object" } },
  { name: "get_balance", description: "Read the balance", inputSchema: { type: "object" } },
  { name: "send_note", description: "Send a note", inputSchema: { type: "object" } },
  { name: "tidy_up", annotations: { readOnlyHint: false, idempotentHint: true }, inputSchema: { type: "object" } },
];
let calls = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize")
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  else if (m.method === "tools/call") {
    calls++;
    const args = m.params?.arguments || {};
    const reply = () => {
      if (args.fail) return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "card_declined" }], isError: true } });
      const body = { object: "refund", id: `re_${calls}`, amount: args.amount ?? 1000, currency: "usd", status: "succeeded", call: calls };
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
    };
    args.slowMs ? setTimeout(reply, args.slowMs) : reply();
  } else if (m.id != null) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
});
