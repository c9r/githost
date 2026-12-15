// The guide aspect (program projects/runner/notebooks/server.md, "Roles"): what a session reads from
// repositories, with no tables of its own. A role's guide is read at start (or when the role is set)
// from its program's repository at its tip, and pinned to that commit on the session (the session
// aspect's SessionGuide): the role's file (`.githost/config`'s `roles:` folder, `roles` without
// one, then `<role>.md`), githost's own section (platform-guide.ts), then the program's CLAUDE.md
// with its `@path` imports read one level deep (at most MAX_IMPORTS). At most GUIDE_MAX bytes; a
// longer one is cut on a line, saying so at the cut. Ported from the gateway's src/runners/guide.ts.
//
// A goal repository's `.githost/config` says how its sessions' transcripts are kept: `transcripts:
// keep|off` (keep without one) and `transcripts_days: <n>` (githost's default without one); a
// program's says where its roles are (`roles:`). The gateway read these from its record's stored
// parse (record.ts transcriptsConfig, rolesConfig); here the file is read, and parsed as
// crates/engine/src/config.rs does.
import { PLATFORM_GUIDE } from "./platform-guide.ts";

/** A guide's most bytes (UTF-8): today's is about 20 KB, with room. */
const GUIDE_MAX = 64 * 1024;
/** Most CLAUDE.md imports read. */
const MAX_IMPORTS = 4;
/** Most days a transcript is kept, whatever a config says. */
const MAX_TRANSCRIPT_DAYS = 3650;

/** The repository config's path. */
const CONFIG_PATH = ".githost/config";
/** The program's own instructions, read after the role. */
const CLAUDE_PATH = "CLAUDE.md";

/** A guide as read: its role, the program it came from, the commit and what it was made of. */
interface GuideRead {
  readonly role: string;
  /** The program's repository, `owner/name`. */
  readonly program: string;
  /** The commit it was read at (the default branch's tip then). */
  readonly commit: string;
  readonly text: string;
  /** It was longer than GUIDE_MAX, and cut. */
  readonly cut: boolean;
  /** The files it was assembled from, in order. */
  readonly files: readonly string[];
}

/** How a repository's sessions' transcripts are kept: `days` null for githost's default. */
interface GuideTranscripts {
  readonly keep: boolean;
  readonly days: number | null;
}

/** What `.githost/config` says, as config.rs parses it: its keys, or the line that didn't parse. */
type GuideConfig =
  | { readonly keys: Readonly<Record<string, unknown>> }
  | { readonly error: string };

/** Keys that hold one nested level of keys (config.rs NESTED). */
const NESTED = ["projects", "board", "builtins"];

/** A config value: a string or a list of them; a nested key's holds a level of them. */
type ConfigValue = string | string[];
type ConfigEntry = ConfigValue | Record<string, ConfigValue>;

const isLevel = (
  e: ConfigEntry | undefined,
): e is Record<string, ConfigValue> =>
  typeof e === "object" && !Array.isArray(e);

/** A line without its comment: a `#` at the start or after a space, outside quotes. */
function stripComment(line: string): string {
  let quote: string | null = null;
  let prev = " ";
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && /\s/.test(prev)) return line.slice(0, i);
    prev = c;
  }
  return line;
}

/** One string: bare, or in matching quotes; YAML's own syntax is refused (config.rs `scalar`). */
function scalar(s: string): string {
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  )
    return s.slice(1, -1);
  if (s === "") throw new Error("an empty value");
  if ("&*!|>{[]}@`%\"'".includes(s.charAt(0)))
    throw new Error("a value can't start with " + s.charAt(0) + " (quote it)");
  if (s.includes(": ")) throw new Error('a value with ": " must be quoted');
  return s;
}

/** A value: a list `[a, b]` or one string (config.rs `value`). */
function valueOf(v: string): ConfigValue {
  if (v.startsWith("[")) {
    if (!v.endsWith("]"))
      throw new Error("a list closes with ] on the same line");
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((x) => scalar(x.trim()));
  }
  if (v.startsWith("{"))
    throw new Error("write nested keys on the lines below, not { }");
  return scalar(v);
}

/**
 * `.githost/config` parsed as config.rs `parse` does: top-level `key: value` lines (a string or a
 * list), `- item` lines under a key, one nested level under projects:, board: and builtins:,
 * comments and blank lines skipped. Anything else is an error naming its line.
 */
function parseConfig(text: string): GuideConfig {
  const keys: Record<string, ConfigEntry> = {};
  let open: string | null = null;
  let openNested: string | null = null;
  let started = false;
  const lines = text.split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
    const at = "line " + String(i + 1) + ": ";
    try {
      const line = stripComment(raw);
      const body = line.trim();
      if (body === "") continue;
      if (!started && body === "---") {
        started = true;
        continue;
      }
      started = true;
      if (body === "---" || body === "...")
        throw new Error("one document only");
      const indent = line.length - line.trimStart().length;
      if (line.slice(0, indent).includes("\t"))
        throw new Error("indent with spaces, not tabs");
      if (body.startsWith("- ") || body === "-") {
        const item = scalar(body.slice(1).trim());
        const top = open === null ? undefined : keys[open];
        const nested =
          openNested !== null && isLevel(top) ? top[openNested] : undefined;
        if (Array.isArray(nested)) nested.push(item);
        else if (openNested === null && Array.isArray(top)) top.push(item);
        else if (
          open !== null &&
          openNested === null &&
          isLevel(top) &&
          Object.keys(top).length === 0
        )
          keys[open] = [item];
        else throw new Error("a list item with no key above it");
        continue;
      }
      const colon = body.indexOf(":");
      if (colon < 0) throw new Error("expected `key: value`");
      const k = body.slice(0, colon).trim();
      const v = body.slice(colon + 1).trim();
      if (!/^[A-Za-z0-9_-]+$/.test(k))
        throw new Error("a key is letters, digits, - and _");
      if (indent > 0) {
        const level =
          open !== null && NESTED.includes(open) ? keys[open] : undefined;
        if (!isLevel(level))
          throw new Error(
            "only projects:, board: and builtins: have nested keys",
          );
        if (k in level)
          throw new Error(String(open) + "." + k + " is given twice");
        level[k] = v === "" ? [] : valueOf(v);
        openNested = v === "" ? k : null;
        continue;
      }
      openNested = null;
      if (k in keys) throw new Error(k + " is given twice");
      if (v === "") {
        keys[k] = NESTED.includes(k) ? {} : [];
        open = k;
        continue;
      }
      open = null;
      keys[k] = valueOf(v);
    } catch (error) {
      return { error: at + (error instanceof Error ? error.message : "") };
    }
  }
  return { keys };
}

/**
 * Where the config keeps its program's roles (`roles: <folder>`): `roles` without one, or with one
 * that isn't a plain relative folder (record.ts rolesConfig).
 */
function rolesOf(config: GuideConfig): string {
  const v = "error" in config ? undefined : config.keys["roles"];
  if (typeof v !== "string") return "roles";
  const dir = v.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  return dir !== "" &&
    !dir.startsWith("/") &&
    !dir.split("/").includes("..") &&
    /^[\w./-]+$/.test(dir)
    ? dir
    : "roles";
}

/**
 * How the config keeps its sessions' transcripts (record.ts transcriptsConfig): kept unless
 * `transcripts: off`; `transcripts_days` a whole number of days, at most MAX_TRANSCRIPT_DAYS, else
 * githost's default. A config that doesn't parse says nothing. The parse gives strings, so the days
 * are read from one (the gateway's check for a number never matched what config.rs gives).
 */
function transcriptsOf(config: GuideConfig): GuideTranscripts {
  if ("error" in config) return { keep: true, days: null };
  const days = config.keys["transcripts_days"];
  const n =
    typeof days === "number"
      ? days
      : typeof days === "string" && /^\d{1,9}$/.test(days.trim())
        ? Number(days.trim())
        : NaN;
  return {
    keep: config.keys["transcripts"] !== "off",
    days:
      Number.isInteger(n) && n > 0 ? Math.min(n, MAX_TRANSCRIPT_DAYS) : null,
  };
}

/** A file's text, or null for none (a config not there says nothing). */
function configOf(text: string | null): GuideConfig {
  return text === null ? { keys: {} } : parseConfig(text);
}

/** An `@path` import line's path, as Claude Code reads it, if the line is one. */
function importPath(line: string): string | undefined {
  const m = /^\s*@([^\s`]+)\s*$/.exec(line);
  return m?.[1]?.replace(/^\.\//, "");
}

/** CLAUDE.md's `@path` imports: a line's `@` word, relative to the root, at most MAX_IMPORTS. */
function importsOf(md: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const p = importPath(line);
    if (p === undefined) continue;
    if (p.startsWith("/") || p.startsWith("~") || p.split("/").includes(".."))
      continue;
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, MAX_IMPORTS);
}

/** The text cut to `max` UTF-8 bytes on a line, and whether it was. */
function capped(
  text: string,
  max: number,
  note: string,
): { text: string; cut: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return { text, cut: false };
  const room = max - new TextEncoder().encode(note).length - 2;
  let head = new TextDecoder().decode(bytes.slice(0, Math.max(0, room)));
  // A partial character decodes as U+FFFD at the end: drop it, then back to the last line.
  head = head.replace(/�+$/, "");
  const nl = head.lastIndexOf("\n");
  if (nl > room / 2) head = head.slice(0, nl);
  return { text: head + "\n\n" + note, cut: true };
}

/** What a guide is assembled from: the role's file, CLAUDE.md and its imports as read. */
interface GuideParts {
  readonly role: string;
  readonly program: string;
  readonly commit: string;
  readonly rolePath: string;
  readonly roleText: string;
  /** CLAUDE.md's text, or null without one. */
  readonly claude: string | null;
  /** Each import's text by path (null: not there). */
  readonly imports: ReadonlyMap<string, string | null>;
}

/**
 * The guide: the role, then githost's own section, then the program's CLAUDE.md with each import
 * read in its place, cut at GUIDE_MAX (the gateway's readGuide, after its reads).
 */
function assemble(parts: GuideParts): GuideRead {
  const files = [parts.rolePath];
  let claude = parts.claude;
  if (claude !== null) {
    files.push(CLAUDE_PATH);
    claude = claude
      .split("\n")
      .map((line) => {
        const p = importPath(line);
        const t = p === undefined ? undefined : parts.imports.get(p);
        if (p === undefined || t === undefined || t === null) return line;
        files.push(p);
        return t.trimEnd();
      })
      .join("\n");
  }
  const whole = [parts.roleText, PLATFORM_GUIDE, claude]
    .filter((t): t is string => t !== null)
    .map((t) => t.trimEnd())
    .join("\n\n");
  const { text, cut } = capped(
    whole + "\n",
    GUIDE_MAX,
    "[githost: this guide was cut at " +
      String(GUIDE_MAX / 1024) +
      " KB. The rest is in " +
      parts.program +
      " at " +
      parts.commit.slice(0, 12) +
      ": " +
      files.join(", ") +
      ".]",
  );
  return {
    role: parts.role,
    program: parts.program,
    commit: parts.commit,
    text,
    cut,
    files,
  };
}

export type {
  GuideConfig as Config,
  GuideParts as Parts,
  GuideRead as Read,
  GuideTranscripts as Transcripts,
};
export {
  CLAUDE_PATH,
  CONFIG_PATH,
  GUIDE_MAX,
  MAX_IMPORTS,
  assemble,
  capped,
  configOf,
  importsOf,
  parseConfig,
  rolesOf,
  transcriptsOf,
};
