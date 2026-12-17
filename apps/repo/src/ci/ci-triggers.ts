// Which of a commit's workflows an event starts, as far as the Repo can tell before a runner reads
// them (ci/0018-placeholders): the event under `on:`, and its branch and tag filters and pull
// request types, as GitHub's. A `paths:` filter needs the changed files, which only the runner
// reads, so it counts as starting here; the runner's settled list drops what it doesn't start. A
// commit none of whose workflows start gets no runner at all, so whatever this can't judge starts
// too, and the runner shows what's wrong with it as a failed run: a file that doesn't parse, one
// without a readable `on:`, a filter that isn't a list of names or whose pattern doesn't compile.
import { parse } from "yaml";
import type { Ask } from "./ci-asks.ts";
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

/** Thrown for what isn't ours to judge: the workflow counts as starting, and the runner says why. */
class Unsure extends Error {}

/** A name or a list of them; null when there's none. A number or anything else in it is Unsure. */
const strings = (v: unknown): string[] | null => {
  if (v === undefined || v === null) return null;
  const list: unknown[] = Array.isArray(v) ? v : [v];
  return list.map((x) => {
    if (typeof x !== "string") throw new Unsure();
    return x;
  });
};

/** The events an `on:` that isn't a map names; none when it can't be read. */
const named = (on: unknown): readonly string[] =>
  (Array.isArray(on) ? on : [on]).filter((x) => typeof x === "string");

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
      throw new Unsure();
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
  try {
    return { starts: startsOn(top, e), name };
  } catch (error) {
    if (error instanceof Unsure) return { starts: true, name };
    throw error;
  }
}

/** Whether a workflow's `on:` starts it for `e`; Unsure when it can't be read. */
function startsOn(top: Record<string, unknown>, e: TriggerEvent): boolean {
  // `on`, or `true` where a YAML 1.1 reader made a boolean of it.
  const on = "on" in top ? top["on"] : top["true"];
  const map = record(on);
  if (map === null) {
    const list = strings(on);
    if (list === null) throw new Unsure();
    // A bare event name still has its defaults (a pull request's types).
    return list.includes(e.name) && passes({}, e);
  }
  if (!(e.name in map)) return false;
  return passes(record(map[e.name]) ?? {}, e);
}

/**
 * The events that run the default branch's workflows at its tip, whatever they're about, with the
 * types GitHub starts them for when a workflow names none: all of them, but pull_request_target's,
 * which are a pull's (opened, synchronize, reopened). pull_request_target is recorded at its pull's
 * event (ci-dispatch-ops.ts targetDispatchFor), and judged by the planner, which reads its branch and
 * path filters too.
 */
const DEFAULT_BRANCH_EVENTS = [
  "issues",
  "issue_comment",
  "pull_request_target",
] as const;
type DefaultBranchEvent = (typeof DEFAULT_BRANCH_EVENTS)[number];

/** A workflow of the default branch: what it listens for there besides pushes and pulls. */
interface Listening {
  readonly name: string | null;
  /** Every event it asks for, whether or not it starts anything here. */
  readonly asks: readonly Ask[];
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

/** An event's `types:`, null for every one: also for a list it can't read, so its run says why. */
function typesOf(v: unknown): readonly string[] | null {
  try {
    return strings(v);
  } catch (error) {
    if (error instanceof Unsure) return null;
    throw error;
  }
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
  const map = record(on) ?? {};
  const asks = [...new Set([...named(on), ...Object.keys(map)])].map(
    (event): Ask => [event, typesOf(record(map[event])?.["types"])],
  );
  const events = DEFAULT_BRANCH_EVENTS.flatMap((event) =>
    asks.flatMap(([name, types]) =>
      name !== event
        ? []
        : [
            {
              event,
              types:
                types === null && event === "pull_request_target"
                  ? PULL_TYPES
                  : types,
            },
          ],
    ),
  );
  const asked = asks.some(([event]) => event === "schedule");
  if (!asked) return { name, asks, events, schedules: [], problem: null };
  try {
    return {
      name,
      asks,
      events,
      schedules: schedulesOf(map["schedule"]),
      problem: null,
    };
  } catch (error) {
    if (!(error instanceof CronError)) throw error;
    return { name, asks, events, schedules: [], problem: error.message };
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
  const map = record(on);
  if (map === null) return named(on).includes("workflow_dispatch") ? [] : null;
  if (!("workflow_dispatch" in map)) return null;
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
