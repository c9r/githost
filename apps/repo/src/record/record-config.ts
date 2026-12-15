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

/**
 * How its sessions' transcripts are kept: `transcripts: off` keeps none (0 days), `transcripts_days:
 * <n>` keeps them n days, and neither is githost's default (null). A config that doesn't parse says
 * nothing, so the default stands, as main had it.
 */
function transcriptDaysOf(p: Parsed): number | null {
  if ("error" in p) return null;
  if (p.keys["transcripts"] === "off") return 0;
  const days = p.keys["transcripts_days"];
  return typeof days === "number" && Number.isInteger(days) && days > 0
    ? Math.min(days, MAX_TRANSCRIPT_DAYS)
    : null;
}

export type { Parsed };
export { configOf, transcriptDaysOf };
