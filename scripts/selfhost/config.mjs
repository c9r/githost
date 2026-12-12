// githost.config.jsonc: one instance's choices, at the repository root, gitignored. `pnpm selfhost`
// asks for what's missing (or takes flags), writes them here, and reads them on every rerun, so an
// upgrade is `git pull` and `pnpm selfhost` with no questions. Keys it doesn't know (another
// project's, such as managed hosting's plans) are kept as they are.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseJsonc } from "./jsonc.mjs";

export const DEFAULTS = {
  prefix: "githost",
  images: { from: "prebuilt", source: "ghcr.io/c9r" },
  acceptance: false,
};

const HEADER = `// githost.config.jsonc: this instance's settings, written by \`pnpm selfhost\` (docs/SELFHOST.md).
// Edit and rerun \`pnpm selfhost\` to apply. Secrets never go here: they live in Cloudflare.
`;

export function loadConfig(path) {
  if (!existsSync(path)) return {};
  return parseJsonc(readFileSync(path, "utf8"), path);
}

/** Write the config if it changed. Comments the operator added are not kept; settings are. */
export function saveConfig(path, cfg) {
  const text = `${HEADER}${JSON.stringify(cfg, null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  writeFileSync(path, text);
  return true;
}

/** A hostname a custom domain can be: lowercase labels, at least one dot, no scheme or path. */
export function validHost(h) {
  return typeof h === "string" && h.length <= 253 && /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h);
}

/** A name prefix for Workers, D1, R2 and queues: what wrangler and R2 both accept. */
export function validPrefix(p) {
  return typeof p === "string" && /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(p);
}

export function interactive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function ask(question, { fallback } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(fallback ? `${question} [${fallback}] ` : `${question} `)).trim();
    return a || fallback || "";
  } finally {
    rl.close();
  }
}

/** Read a line without echoing it (a secret). */
export function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    stdout.write(question + " ");
    let s = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (fn) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", on);
      stdout.write("\n");
      fn();
    };
    const on = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") return done(() => resolve(s));
        if (c === "\u0003") return done(() => reject(new Error("interrupted")));
        if (c === "\u007f" || c === "\b") s = s.slice(0, -1);
        else s += c;
      }
    };
    stdin.on("data", on);
  });
}
