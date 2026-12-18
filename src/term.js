// Small terminal helpers: colour that switches itself off when it should, a spinner, and a yes/no question.
import readline from "node:readline";

const on = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (open, close) => (s) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));

export const c = {
  bold: paint(1, 22),
  dim: paint(2, 22),
  green: paint(32, 39),
  orange: paint("38;5;208", 39),
  red: paint(31, 39),
  blue: paint("38;5;69", 39),
  cyan: paint(36, 39),
};

export const tick = c.green("✓");
export const say = (s = "") => process.stdout.write(s + "\n");

export function spinner(text) {
  if (!process.stdout.isTTY) {
    say(`  ${text}…`);
    say();
    return { update() {}, stop: (final) => final && say(final) };
  }
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  let i = 0;
  const draw = () => process.stdout.write(`\r\x1b[2K  ${c.blue(frames[i++ % frames.length])} ${text}`);
  draw();
  const timer = setInterval(draw, 80);
  return {
    update(t) {
      text = t;
    },
    stop(final) {
      clearInterval(timer);
      process.stdout.write("\r\x1b[2K");
      if (final) say(final);
    },
  };
}

export function ask(question, def = true) {
  if (!process.stdin.isTTY) return Promise.resolve(def);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`  ${question} ${c.dim(def ? "[Y/n]" : "[y/N]")} `, (a) => {
      rl.close();
      const t = a.trim().toLowerCase();
      resolve(t ? t.startsWith("y") : def);
    });
  });
}

export function pad(s, n) {
  const visible = String(s).replace(/\x1b\[[0-9;]*m/g, "");
  return s + " ".repeat(Math.max(0, n - visible.length));
}
