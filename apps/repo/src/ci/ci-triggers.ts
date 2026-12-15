// Which of a commit's workflows an event starts, as far as the Repo can tell before a runner reads
// them (ci/0018-placeholders): the event under `on:`, and its branch and tag filters and pull
// request types, as GitHub's. A `paths:` filter needs the changed files, which only the runner
// reads, so it counts as starting here; the runner's settled list drops what it doesn't start. A
// file that doesn't parse starts too: the runner shows it as a failed run.
import { parse } from "yaml";
import { checkSchedule, CronError, type Schedule } from "./ci-cron.ts";

/** The event as the filters see it: its name, the branch or tag it's on, and a pull's action. */
interface TriggerEvent {
  readonly name: string;
  /** A push's ref (`refs/heads/x`, `refs/tags/v1`); a pull's or merge group's base branch. */
  readonly ref: string;
  readonly action?: string | undefined;
}

/** What a workflow file says of an event: whether it starts, and the workflow's name. */
interface Trigger {
  readonly starts: boolean;
  readonly name: string | null;
}

/** GitHub's default pull_request types. */
const PULL_TYPES = ["opened", "synchronize", "reopened"];

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const strings = (v: unknown): string[] | null =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : null;

/**
 * GitHub's filter pattern as a regex: `*` any run but `/`, `**` any run, `?` and `+` the
 * preceding character optional or repeated, `[...]` a class; the rest literal.
 */
function patternOf(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === "*") {
      if (glob.charAt(i + 1) === "*") {
        out += ".*";
        i++;
      } else out += "[^/]*";
    } else if (c === "?" || c === "+") out += c;
    else if (c === "[") {
      const end = glob.indexOf("]", i);
      if (end === -1) out += "\\[";
      else {
        out += glob.slice(i, end + 1);
        i = end;
      }
    } else out += c.replace(/[.\\^$|(){}]/g, "\\$&");
  }
  return new RegExp("^" + out + "$");
}

/** Whether `name` passes `patterns`, read in order: a `!` pattern excludes what it matches. */
function matches(patterns: readonly string[], name: string): boolean {
  let hit = false;
  for (const p of patterns) {
    const not = p.startsWith("!");
    let re: RegExp;
    try {
      re = patternOf(not ? p.slice(1) : p);
    } catch {
      continue;
    }
    if (re.test(name)) hit = !not;
  }
  return hit;
}

/** A filter pair (`branches`/`branches-ignore`) on `name`: undefined when neither is given. */
function pair(
  cfg: Record<string, unknown>,
  key: string,
  name: string,
): boolean | undefined {
  const only = strings(cfg[key]);
  if (only !== null) return matches(only, name);
  const ignore = strings(cfg[key + "-ignore"]);
  if (ignore !== null) return !matches(ignore, name);
  return undefined;
}

const short = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** The event's own filters under `on.<event>`. */
function passes(cfg: Record<string, unknown>, e: TriggerEvent): boolean {
  if (e.name === "push") {
    const tag = e.ref.startsWith("refs/tags/");
    const name = tag ? e.ref.slice("refs/tags/".length) : short(e.ref);
    const branches = pair(cfg, "branches", tag ? "" : name);
    const tags = pair(cfg, "tags", tag ? name : "");
    // As GitHub's: with only branch filters, tags don't start it, and the other way round.
    if (tag) return tags ?? branches === undefined;
    return branches ?? tags === undefined;
  }
  if (e.name === "pull_request" || e.name === "pull_request_target") {
    const types = strings(cfg["types"]) ?? PULL_TYPES;
    if (e.action !== undefined && !types.includes(e.action)) return false;
    return pair(cfg, "branches", short(e.ref)) ?? true;
  }
  if (e.name === "merge_group")
    return pair(cfg, "branches", short(e.ref)) ?? true;
  return true;
}

/** What workflow file `content` says of event `e`. */
function triggerOf(content: string, e: TriggerEvent): Trigger {
  let doc: unknown;
  try {
    doc = parse(content);
  } catch {
    return { starts: true, name: null };
  }
  const top = record(doc);
  if (top === null) return { starts: true, name: null };
  const name = typeof top["name"] === "string" ? top["name"] : null;
  // `on`, or `true` where a YAML 1.1 reader made a boolean of it.
  const on = "on" in top ? top["on"] : top["true"];
  const list = strings(on);
  // A bare event name still has its defaults (a pull request's types).
  if (list !== null)
    return { starts: list.includes(e.name) && passes({}, e), name };
  const map = record(on);
  if (map === null || !(e.name in map)) return { starts: false, name };
  const cfg = record(map[e.name]);
  return { starts: passes(cfg ?? {}, e), name };
}

/**
 * The events that run the default branch's workflows at its tip, whatever they're about, with the
 * types GitHub starts them for when a workflow names none: all of them.
 */
const DEFAULT_BRANCH_EVENTS = ["issues", "issue_comment"] as const;
type DefaultBranchEvent = (typeof DEFAULT_BRANCH_EVENTS)[number];

/** A workflow of the default branch: what it listens for there besides pushes and pulls. */
interface Listening {
  readonly name: string | null;
  readonly events: readonly {
    readonly event: DefaultBranchEvent;
    /** Its `types:`; null when it names none, for every one. */
    readonly types: readonly string[] | null;
  }[];
  readonly schedules: readonly Schedule[];
  /** What's wrong with its `schedule:`, in words: a workflow with any runs on no schedule. */
  readonly problem: string | null;
}

/** The most entries a workflow's `schedule:` may have. */
const MAX_SCHEDULES = 50;

function schedulesOf(v: unknown): readonly Schedule[] {
  if (!Array.isArray(v))
    throw new CronError("schedule is a list of entries, each with a cron");
  if (v.length > MAX_SCHEDULES)
    throw new CronError(
      `a workflow has at most ${String(MAX_SCHEDULES)} schedules`,
    );
  return v.map((entry): Schedule => {
    const e = record(entry);
    const cron = e?.["cron"];
    const timezone = e?.["timezone"] ?? null;
    if (typeof cron !== "string")
      throw new CronError("each entry needs a cron, in quotes");
    if (timezone !== null && typeof timezone !== "string")
      throw new CronError("a timezone is an IANA name, in quotes");
    const s = { cron: cron.trim(), timezone };
    checkSchedule(s);
    return s;
  });
}

/** What workflow file `content`, on the default branch, listens for; null for one that doesn't parse. */
function listeningOf(content: string): Listening | null {
  let top: Record<string, unknown> | null;
  try {
    top = record(parse(content));
  } catch {
    return null;
  }
  if (top === null) return null;
  const name = typeof top["name"] === "string" ? top["name"] : null;
  const on = "on" in top ? top["on"] : top["true"];
  const list = strings(on);
  const map = list === null ? (record(on) ?? {}) : {};
  const events = DEFAULT_BRANCH_EVENTS.flatMap((event) =>
    (list !== null ? list.includes(event) : event in map)
      ? [{ event, types: strings(record(map[event])?.["types"]) }]
      : [],
  );
  const asked = list !== null ? list.includes("schedule") : "schedule" in map;
  if (!asked) return { name, events, schedules: [], problem: null };
  try {
    return {
      name,
      events,
      schedules: schedulesOf(map["schedule"]),
      problem: null,
    };
  } catch (error) {
    if (!(error instanceof CronError)) throw error;
    return { name, events, schedules: [], problem: error.message };
  }
}

/** One of `on.workflow_dispatch`'s inputs, as a form asks for it. */
interface DispatchInput {
  readonly name: string;
  readonly description: string | null;
  readonly required: boolean;
  /** Its default as a form field's text; "" without one. */
  readonly default: string;
  readonly kind: "string" | "boolean" | "number" | "choice" | "environment";
  /** A choice's options; none for the rest. */
  readonly options: readonly string[];
}

const KINDS: readonly DispatchInput["kind"][] = [
  "string",
  "boolean",
  "number",
  "choice",
  "environment",
];

const scalar = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v)
    : "";

/**
 * What running workflow file `content` by hand asks for: its `workflow_dispatch` inputs, none for
 * one that takes none, null for a file without that trigger (or one that doesn't parse). The runner
 * has the last word on what's filled in.
 */
function dispatchInputsOf(content: string): readonly DispatchInput[] | null {
  let top: Record<string, unknown> | null;
  try {
    top = record(parse(content));
  } catch {
    return null;
  }
  if (top === null) return null;
  const on = "on" in top ? top["on"] : top["true"];
  const list = strings(on);
  if (list !== null) return list.includes("workflow_dispatch") ? [] : null;
  const map = record(on);
  if (map === null || !("workflow_dispatch" in map)) return null;
  const inputs = record(record(map["workflow_dispatch"])?.["inputs"]);
  return Object.entries(inputs ?? {}).map(([name, v]): DispatchInput => {
    const i = record(v) ?? {};
    return {
      name,
      description:
        typeof i["description"] === "string" ? i["description"] : null,
      required: i["required"] === true,
      default: scalar(i["default"]),
      kind: KINDS.find((k) => k === i["type"]) ?? "string",
      options: Array.isArray(i["options"]) ? i["options"].map(scalar) : [],
    };
  });
}

export type {
  DefaultBranchEvent,
  DispatchInput,
  Listening,
  Trigger,
  TriggerEvent,
};
export {
  DEFAULT_BRANCH_EVENTS,
  dispatchInputsOf,
  listeningOf,
  matches,
  triggerOf,
};
