// Receipts for OpenClaw: sends each tool call to your Receipts server. Install with
//   openclaw plugins install --link ./integrations/openclaw --force && openclaw plugins enable receipts
// and set RECEIPTS_URL (and RECEIPTS_TOKEN) where the Gateway runs. Without RECEIPTS_URL it does
// nothing. https://github.com/aptrok/receipts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "receipts",
  name: "Receipts",
  description: "Sends each tool call to your Receipts server.",
  register(api) {
    const url = process.env.RECEIPTS_URL;
    if (!url) return;
    api.on("after_tool_call", async (event, ctx) => {
      try {
        await fetch(`${url.replace(/\/$/, "")}/hook/openclaw`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.RECEIPTS_TOKEN || ""}` },
          body: JSON.stringify({ hook_event_name: event.error ? "PostToolUseFailure" : "PostToolUse", tool_name: event.toolName, tool_input: event.params || {}, error: event.error, session_id: ctx?.sessionId }),
          signal: AbortSignal.timeout(5000),
        });
      } catch {} // a server that's down never blocks the agent
    });
  },
});
