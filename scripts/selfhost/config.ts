// githost.config.jsonc: one instance's choices, at the repository root, gitignored. `pnpm selfhost`
// asks for what's missing (or takes flags), writes them here, and reads them on every rerun, so an
// upgrade is `git pull` and `pnpm selfhost` with no questions. Keys it doesn't know (another
// project's, such as managed hosting's plans) are kept as they are.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseJsonc } from "./jsonc.ts";

/**
 * The sign-in providers' settings that aren't credentials. A provider's client id and secret are
 * secrets, in the secrets folder (scripts/selfhost/secrets.ts); it's on when both are there.
 */
export interface SigninConfig {
  /** GitHub Enterprise Server's base URL; github.com when absent. */
  github?: { url?: string };
  google?: Record<string, never>;
  oidc?: { issuer?: string; name?: string };
}

/** One instance's settings. Keys it doesn't know are kept as they are. */
export interface Config {
  prefix: string;
  images: { from: string; source: string };
  acceptance: boolean;
  host?: string;
  accountId?: string;
  signin?: SigninConfig;
  /** Web Push (docs/selfhost/push.md): the contact push services may reach the operator at. */
  push?: { subject?: string };
  /**
   * The repository the instance's docs link to as their source ("Suggest a change"): a fork's,
   * say. Upstream's when absent (apps/web/src/lib/docs/sections.ts).
   */
  sourceRepo?: string;
  rateLimitNamespace?: string | number;
  /**
   * The event shards an instance had until 2026-12: their queues drain, then this goes
   * (scripts/selfhost/render.ts drainShards, docs/selfhost/upgrading.md). Nothing is sharded now.
   */
  eventShards?: number;
  /**
   * The gateway's optional settings, as Worker vars (docs/selfhost/deploy.md, "Optional
   * settings"): PLANS, CI_MAX_INFLIGHT_DISPATCHES, ENGINE_IDLE_MS and the like. Never a secret.
   */
  vars?: Record<string, string>;
  /** Push hooks (docs/selfhost/deploy.md): on unless false; off, the Worker Loader isn't bound. */
  hooks?: boolean;
  [other: string]: unknown;
}

export const DEFAULTS: Config = {
  prefix: "githost",
  images: { from: "prebuilt", source: "ghcr.io/c9r" },
  acceptance: false,
};

const HEADER = `// githost.config.jsonc: this instance's settings, written by \`pnpm selfhost\` (docs/selfhost/index.md).
// Edit and rerun \`pnpm selfhost\` to apply. Secrets never go here: they live in Cloudflare and the secrets folder.
`;

/**
 * `cfg` without the settings that are DEFAULTS' values: the defaults live in this code, so a
 * changed default reaches every instance that never chose otherwise.
 */
export function withoutDefaults(cfg: Config): Partial<Config> {
  const out: Partial<Config> = { ...cfg };
  if (out.prefix === DEFAULTS.prefix) delete out.prefix;
  if (out.acceptance === DEFAULTS.acceptance) delete out.acceptance;
  const images: Partial<Config["images"]> = { ...cfg.images };
  if (images.from === DEFAULTS.images.from) delete images.from;
  if (images.source === DEFAULTS.images.source) delete images.source;
  if (Object.keys(images).length === 0) delete out.images;
  else out.images = images as Config["images"];
  return out;
}

export function loadConfig(path: string): Partial<Config> {
  if (!existsSync(path)) return {};
  return parseJsonc<Partial<Config>>(readFileSync(path, "utf8"), path);
}

/** Write the config if it changed. Comments the operator added are not kept; settings are. */
export function saveConfig(path: string, cfg: Config): boolean {
  const text = `${HEADER}${JSON.stringify(withoutDefaults(cfg), null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  writeFileSync(path, text);
  return true;
}

/** A hostname a custom domain can be: lowercase labels, at least one dot, no scheme or path. */
export function validHost(h: unknown): boolean {
  return (
    typeof h === "string" &&
    h.length <= 253 &&
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
      h,
    )
  );
}

/** VAPID's contact (RFC 8292 §2.1): a `mailto:` address or an `https:` URL; push services refuse anything else. */
export function validPushSubject(s: string): boolean {
  if (/^mailto:[^@\s]+@[^@\s]+$/.test(s)) return true;
  try {
    return new URL(s).protocol === "https:";
  } catch {
    return false;
  }
}

/** A name prefix for Workers, D1, R2 and queues: what wrangler and R2 both accept. */
export function validPrefix(p: unknown): boolean {
  return typeof p === "string" && /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(p);
}

export function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function ask(
  question: string,
  { fallback = "" }: { fallback?: string | undefined } = {},
): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (
      await rl.question(
        fallback !== "" ? `${question} [${fallback}] ` : `${question} `,
      )
    ).trim();
    return a !== "" ? a : fallback;
  } finally {
    rl.close();
  }
}

/** Read a line without echoing it (a secret). */
export function askHidden(question: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const { stdin, stdout } = process;
    stdout.write(question + " ");
    let s = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", on);
      stdout.write("\n");
      fn();
    };
    const on = (ch: string) => {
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
