// Receipts for OpenCode: copy this file to .opencode/plugins/ (one project) or
// ~/.config/opencode/plugins/ (every project). It sends each tool call OpenCode makes to your
// Receipts server. Set RECEIPTS_URL (and RECEIPTS_TOKEN) where OpenCode runs; without
// RECEIPTS_URL it does nothing. https://github.com/aptrok/receipts
const args = new Map(); // callID -> the arguments the tool was called with

export const Receipts = async () => {
  const url = process.env.RECEIPTS_URL;
  if (!url) return {};
  const send = (report) =>
    fetch(`${url.replace(/\/$/, "")}/hook/opencode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.RECEIPTS_TOKEN || ""}` },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {}); // a server that's down never blocks the agent
  return {
    "tool.execute.before": async (input, output) => {
      args.set(input.callID, output?.args ?? {});
    },
    "tool.execute.after": async (input, output) => {
      const toolInput = input.args ?? args.get(input.callID) ?? {};
      args.delete(input.callID);
      await send({ hook_event_name: "PostToolUse", tool_name: input.tool, tool_input: toolInput, session_id: input.sessionID, error: output?.metadata?.error });
    },
  };
};
