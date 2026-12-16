// `.githost/config` as a record pass read it (the engine's config.rs parses it; this reads its keys
// as record.rs does), adapted from the gateway's repo/record.ts. Stored with the summary, so a
// page says what githost read and where its parts come from.
import type * as Record_ from "./record.ts";

/** The engine's parse of `.githost/config`: its keys and what it ignored, or why it failed. */
type Parsed =
  | {
      readonly keys: Readonly<Record<string, unknown>>;
      readonly warnings: readonly string[];
    }
  | { readonly error: string };

/** What an absent key means (record.rs CONVENTION); `[]` turns the part off. */
const CONVENTION: Readonly<Record<string, string>> = {
  status: "STATUS.md",
  plan: "PLAN.md",
  issues: "issues",
  decisions: "decisions",
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A key's value as a list (config.rs `list`; "top.nested" for a nested key). */
function listOf(p: Parsed, key: string): string[] {
  if ("error" in p) return [];
  const [top = "", nested] = key.split(".");
  let v: unknown = p.keys[top];
  if (v === undefined && nested === undefined) v = CONVENTION[top];
  if (nested !== undefined) v = isRecord(v) ? v[nested] : undefined;
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

/** A project's branch pattern, as record.rs reads it: `project/{name}` by default. */
function branchOf(p: Parsed): string | null {
  if ("error" in p) return null;
  if (p.keys["branch"] === undefined) return "project/{name}";
  const b = listOf(p, "branch")[0];
  return b?.includes("{name}") === true ? b : null;
}

/** An index folder as record.rs reads it: the first non-empty name, slashes trimmed; null without one. */
function folderOf(p: Parsed, key: "issues" | "decisions"): string | null {
  return (
    listOf(p, key)
      .map((f) => f.replace(/^\/+|\/+$/g, ""))
      .find((f) => f !== "") ?? null
  );
}

/** The record's `config`: what githost read from `.githost/config` (empty lists: none, or it failed). */
function configOf(p: Parsed): Record_.Config {
  return {
    status: listOf(p, "status"),
    plan: listOf(p, "plan"),
    include: listOf(p, "projects.include"),
    exclude: listOf(p, "projects.exclude"),
    branch: branchOf(p),
    issues: folderOf(p, "issues"),
    decisions: folderOf(p, "decisions"),
  };
}

/** The longest `transcripts_days` counts (main's cap): ten years. */
const MAX_TRANSCRIPT_DAYS = 3650;

/** `transcripts:` as written: kept, not kept, or neither. Any case, since off is easily `Off`. */
function keeps(v: unknown): boolean | undefined {
  if (v === undefined) return true;
  const said = typeof v === "string" ? v.toLowerCase() : "";
  if (said === "off" || said === "false") return false;
  return said === "keep" || said === "on" || said === "true" ? true : undefined;
}

/** `transcripts_days:` as written (the engine's parse keeps every value a string), or undefined. */
function daysOf(v: unknown): number | undefined {
  return typeof v === "string" && /^0*[1-9]\d*$/.test(v)
    ? Math.min(Number(v), MAX_TRANSCRIPT_DAYS)
    : undefined;
}

/**
 * How its sessions' transcripts are kept: `transcripts: off` (or false) keeps none (0 days),
 * `transcripts_days: <n>` keeps them n days, and neither is githost's default (null). A value that
 * says neither is the default, with a warning (settingWarnings). A config that doesn't parse is
 * null too, and its error goes with it (RecordOps.transcripts): the start is refused.
 */
function transcriptDaysOf(p: Parsed): number | null {
  if ("error" in p) return null;
  if (keeps(p.keys["transcripts"]) === false) return 0;
  return daysOf(p.keys["transcripts_days"]) ?? null;
}

/** What its sessions' settings say that githost doesn't read, as the page's warnings. */
function settingWarnings(p: Parsed): string[] {
  if ("error" in p) return [];
  const out: string[] = [];
  if (keeps(p.keys["transcripts"]) === undefined)
    out.push("transcripts: takes keep or off, so transcripts are kept");
  const days = p.keys["transcripts_days"];
  if (days !== undefined && daysOf(days) === undefined)
    out.push(
      "transcripts_days: takes a whole number of days, so the default stands",
    );
  return out;
}

/**
 * The folder its roles are in (`roles: <folder>`), each `<role>.md`; null without one, or with one
 * that isn't a plain relative folder, which is the convention's `roles`.
 */
function rolesOf(p: Parsed): string | null {
  if ("error" in p) return null;
  const v = p.keys["roles"];
  if (typeof v !== "string") return null;
  const dir = v.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  return /^[\w.-]+(\/[\w.-]+)*$/.test(dir) && !dir.split("/").includes("..")
    ? dir
    : null;
}

export type { Parsed };
export { configOf, rolesOf, settingWarnings, transcriptDaysOf };
