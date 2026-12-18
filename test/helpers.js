// Test helpers: temporary folders and a minimal MCP client that talks to a process over stdio.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BIN = path.join(ROOT, "bin", "receipts.js");
export const FAKE = path.join(ROOT, "test", "fixtures", "fake-server.js");

export const tmp = (name = "receipts-") => fs.mkdtempSync(path.join(os.tmpdir(), name));

export function mcpClient(command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  let buf = "", stderr = "", id = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
  child.stderr.on("data", (d) => (stderr += d));
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}. stderr: ${stderr}`)), 8000);
      waiting.set(n, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    });
  const notify = (method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const start = async (name = "claude-ai") => {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } });
    notify("notifications/initialized");
    return init;
  };
  const call = (name, args) => request("tools/call", { name, arguments: args });
  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      child.on("exit", (code) => resolve(code));
      child.stdin.end();
    });
  return { child, request, notify, start, call, close, stderr: () => stderr };
}

export const text = (m) => m.result?.content?.map((c) => c.text).join(" ") ?? "";

export function readJsonl(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")))
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) if (line) out.push(JSON.parse(line));
  return out;
}
