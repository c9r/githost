// An agent's sessions and the runners they run on (docs/api/runners.md), read and written through
// /api/v3. This adapter is the only place that knows the shapes. Each call is one subrequest.
import * as Ending from "@githost/auth/ending";
import { onMachine } from "@githost/auth/machine";
import type { RunsOnFrom } from "@githost/lib/agent-model";
import { ApiError, type Api } from "./api";
import type { LedgerEntry, LedgerState } from "./ledger.ts";
import { issuePath } from "./format";
import { usd, usdDown, usdExact, usdRow } from "./money";
import type { Goal } from "./goal";
import type { StartCause } from "./started";
import { issueFilePath } from "./record";

export { usd, usdDown, usdExact, usdRow };
export { ledgerChange, type LedgerEntry, type LedgerState } from "./ledger.ts";

type Json = Record<string, unknown>;

export {
  GOAL_TEXT_MAX,
  goalInput,
  goalOfKey,
  goalWords,
  parseGoal,
  type Goal,
} from "./goal";

export type SessionState =
  | "starting"
  | "running"
  | "asleep"
  | "stopping"
  | "ended";
/** The agent's compact state: its live session's, `unheard` while nothing takes its deliveries, or `none`. */
export type CompactState =
  | "starting"
  | "running"
  | "unheard"
  | "asleep"
  | "stopping"
  | "none";

/** The comment or review that woke a session: what it was, on which issue or pull request, and where. */
export interface WokenFrom {
  what: "comment" | "review" | "line comment";
  title: string;
  href: string;
}

/** Why an asleep session isn't between turns (@githost/auth/ending): a refused turn, a limit, no funds. */
export type AsleepWhy = Pick<Ending.Ending, "why" | "until" | "next">;

export interface AgentSession {
  id: string;
  agent: string;
  runner: string;
  harness: string;
  state: SessionState;
  since: number;
  startedAt: number;
  startedBy: string;
  /** What started it when nobody did by hand (a rule, an assignment); null for a start by hand. */
  cause: StartCause | null;
  goal: Goal | null;
  message: string | null;
  goalSetAt: number | null;
  goalSetBy: string | null;
  /** The session this one renewed. */
  renews: string | null;
  nativeId: string | null;
  workdir: string | null;
  endedAt: number | null;
  endedWhy: string | null;
  /** Who asked it to end (stop, renew, retire), where the API says. */
  endedBy: string | null;
  /** Running, but nothing has taken its deliveries since then. */
  unheardSince: number | null;
  /** Asleep with something against it: why, and what starts it again; null for a plain sleep. */
  asleepWhy: AsleepWhy | null;
  /** Who last woke it from asleep (a comment's writer, whoever messaged it, or a wake by hand), and
   *  when; null when nobody has, or when it woke itself (githost on its behalf, its own watch answered). */
  wokenBy: string | null;
  wokenAt: number | null;
  /** What they wrote that woke it, read by the viewer (lib/account/sessions.ts wokenFromOf); null when
   *  it wasn't a comment or review, or is where the viewer can't read. */
  wokenFrom: WokenFrom | null;
  /** The role it was started in, and the guide githost read for it, pinned to a commit. */
  role: Role | null;
  /** What its harness says it used, turn by turn (docs/api/runners.md "Usage"); null before a report. */
  usage: Usage | null;
  /** A start that resumes an earlier conversation: that session, whether it did, and why not. */
  resumes: string | null;
  resumed: boolean | null;
  freshWhy: string | null;
  /** What its runner kept of its work when it ended, repository by repository; null before an end. */
  kept: Kept[] | null;
  /** It runs under Remote Control: its runner has said its link. */
  remoteControl: boolean;
  /** What it runs on, and where each came from; null for a session from before githost chose. */
  model: string | null;
  effort: string | null;
  modelFrom: RunsOnFrom | null;
  effortFrom: RunsOnFrom | null;
  /** Its claude.ai/code link, given only to the person whose Claude login it runs on; null otherwise. */
  remoteControlUrl: string | null;
}

/** Where a model or effort came from, off the API; null for anything else. */
function runsOnFromOf(v: unknown): RunsOnFrom | null {
  return v === "chosen" || v === "role" || v === "creator" || v === "default"
    ? v
    : null;
}

/** One repository's work at a session's end, as its runner kept it (or couldn't). */
export interface Kept {
  /** The repository's folder, relative to the agent's. */
  folder: string;
  /** The repository on githost, owner/name, where the runner said. */
  repository: string | null;
  /** The ended branch it was pushed to, and its commit; null when nothing was pushed. */
  ref: string | null;
  sha: string | null;
  /** Not kept: nothing to keep, skipped or failed; null when kept. */
  result: "nothing" | "skipped" | "failed" | null;
  notes: string[];
}

/** A kept entry from the API (`kept` on a session), or null when it isn't one. */
export function keptOf(v: unknown): Kept | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.repo !== "string") return null;
  const result =
    o.result === "nothing" || o.result === "skipped" || o.result === "failed"
      ? o.result
      : null;
  return {
    folder: o.repo,
    repository: str(o.repository),
    ref: str(o.ref),
    sha: str(o.sha),
    result,
    notes: Array.isArray(o.notes)
      ? o.notes.filter((n): n is string => typeof n === "string")
      : [],
  };
}

/** A session's kept work from the API: null when it has none to say. */
export function keptListOf(v: unknown): Kept[] | null {
  if (!Array.isArray(v)) return null;
  return v.flatMap((k) => {
    const one = keptOf(k);
    return one === null ? [] : [one];
  });
}

/** What happened to one repository's work, in a few words, beside its branch when it has one. */
export function keptWords(k: Kept): string {
  if (k.result === "nothing") return "nothing to keep: all of it was pushed";
  if (k.result === "skipped") return "not kept";
  if (k.result === "failed") return "couldn't be kept";
  return "kept on";
}

export interface Role {
  role: string;
  /** The program's repository, owner/name. */
  program: string;
  commit: string;
  /** The files the guide was read from, the role's own first. */
  files: string[];
}

/** Token sums by model. */
export interface Usage {
  /** The latest turn's state: working, or idle (waiting for its next message). */
  activity: "working" | "idle" | null;
  activitySince: number | null;
  reportedAt: number | null;
  models: {
    model: string;
    /** Read afresh or written to the cache: input's price and up. */
    uncached: number;
    /** Read from the cache. */
    cached: number;
    output: number;
  }[];
}

export interface Compact {
  state: CompactState;
  since: number | null;
  session: string | null;
}

/**
 * An agent's budget (docs/api/runners.md "Budgets"), in notional US dollars priced from what its
 * sessions reported: githost bills nobody for it. `budget` null: it has none, and may spend freely.
 */
export interface Budget {
  budget: number | null;
  spent: number;
  /** What it handed down to the agents it made. */
  allotted: number;
  headroom: number | null;
  exhausted: boolean;
  exhaustedAt: number | null;
  /** Models it couldn't price, priced at the dearest it knows. */
  unpriced: string[];
}

function ledgerStateOf(v: unknown): LedgerState | null {
  if (typeof v !== "object" || v === null) return null;
  const b = v as Json;
  return {
    budget: dollars(b.budget_usd),
    spent: dollars(b.spent_usd) ?? 0,
    allotted: dollars(b.allotted_usd) ?? 0,
  };
}

const dollars = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function budgetOf(v: unknown): Budget | null {
  if (typeof v !== "object" || v === null) return null;
  const b = v as Json;
  return {
    budget: dollars(b.budget_usd),
    spent: dollars(b.spent_usd) ?? 0,
    allotted: dollars(b.allotted_usd) ?? 0,
    headroom: dollars(b.headroom_usd),
    exhausted: b.exhausted === true,
    exhaustedAt: time(b.exhausted_at),
    unpriced: Array.isArray(b.unpriced_models)
      ? b.unpriced_models.filter((m): m is string => typeof m === "string")
      : [],
  };
}

const KINDS = [
  "set",
  "spend",
  "allot",
  "release",
  "fund",
  "return",
  "returned",
] as const;
function ledgerOf(v: unknown): LedgerEntry[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((e): e is Json => typeof e === "object" && e !== null)
    .map((e) => ({
      id: txt(e.id),
      at: time(e.at) ?? 0,
      kind: KINDS.find((k) => k === e.kind) ?? "set",
      amount: dollars(e.amount_usd) ?? 0,
      by: str(e.by),
      session: str(e.session),
      agent: str(e.agent),
      tokens:
        e.kind === "spend"
          ? {
              uncached: num(e.uncached_input_tokens),
              cached: num(e.cached_input_tokens),
              output: num(e.output_tokens),
            }
          : null,
      budget: dollars(e.budget_usd),
      spent: dollars(e.spent_usd) ?? 0,
      allotted: dollars(e.allotted_usd) ?? 0,
      before: ledgerStateOf(e.before),
    }));
}

/**
 * A budget in words, the same everywhere: "$12.40 spent of $50.00", then what's left ("$37.60
 * left") or, as turns overshoot, what's over ("$0.37 over"). Handed down counts as gone.
 */
export function budgetWords(b: Budget): {
  spent: string;
  rest: string;
  over: boolean;
} {
  const total = b.budget ?? 0;
  const gone = b.spent + b.allotted;
  const over = gone > total;
  return {
    spent: `${usdDown(b.spent)} spent of ${usdExact(total)}`,
    rest: over
      ? `${usd(gone - total)} over`
      : `${usdDown(b.headroom ?? total - gone)} left`,
    over,
  };
}

const budgetBase = (agent: string) =>
  `/users/${encodeURIComponent(agent)}/budget`;

/** The agent's budget and its newest ledger rows; null when the viewer may not see it. */
export async function loadBudget(
  api: Api,
  agent: string,
  perPage = 10,
): Promise<{ budget: Budget; ledger: LedgerEntry[] } | null> {
  try {
    const r = await api.v3<Json>(`${budgetBase(agent)}?per_page=${perPage}`);
    const b = budgetOf(r);
    return b === null ? null : { budget: b, ledger: ledgerOf(r.ledger) };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/** Fund the agent: its budget grows by `amount`. `resumed`: it had run out, and now goes on. */
export async function fundAgent(
  api: Api,
  agent: string,
  amount: number,
): Promise<{ budget: Budget | null; resumed: boolean }> {
  const r = await api.v3send<Json>("POST", budgetBase(agent), {
    amount_usd: amount,
  });
  return { budget: budgetOf(r), resumed: r.resumed === true };
}

const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;
/** A string or number field as text; anything else as `or`. */
const txt = (v: unknown, or = ""): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : or;
/** A form field as text ("" when absent or a file). */
const field = (f: FormData, k: string): string => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};
const time = (v: unknown): number | null =>
  typeof v === "string" ? Date.parse(v) : null;

/** What started a session, from the API's `rule` (docs/api/runners.md): null for a start by hand. */
export function causeOf(s: Json): StartCause | null {
  const r = s.rule;
  if (typeof r !== "object" || r === null) return null;
  const o = r as Json;
  return typeof o.repository === "string" && typeof o.name === "string"
    ? { kind: "rule", repo: o.repository, hook: o.name }
    : null;
}

export function goalOf(v: unknown): Goal | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Json;
  const words = typeof o.text === "string" ? { text: o.text } : {};
  if (typeof o.repo !== "string")
    return typeof o.text === "string" ? { text: o.text } : null;
  if (typeof o.number === "number")
    return { repo: o.repo, number: o.number, ...words };
  if (typeof o.path === "string")
    return { repo: o.repo, path: o.path, ...words };
  return null;
}

export function sessionOf(s: Json): AgentSession {
  return {
    id: txt(s.id),
    agent: txt(s.agent, ""),
    runner: txt(s.runner, ""),
    harness: txt(s.harness, ""),
    state: (str(s.state) ?? "ended") as SessionState,
    since: time(s.since) ?? 0,
    startedAt: time(s.started_at) ?? 0,
    startedBy: txt(s.started_by, ""),
    cause: causeOf(s),
    goal: goalOf(s.goal),
    message: str(s.message),
    goalSetAt: time(s.goal_set_at),
    goalSetBy: str(s.goal_set_by),
    renews: str(s.renews),
    nativeId: str(s.native_id),
    workdir: str(s.workdir),
    endedAt: time(s.ended_at),
    endedWhy: str(s.ended_why),
    endedBy: str(s.ended_by),
    unheardSince: time(s.unheard_since),
    asleepWhy: s.state === "asleep" ? asleepWhyOf(s.ending) : null,
    wokenBy: str(s.woken_by),
    wokenAt: time(s.woken_at),
    wokenFrom: null,
    role: roleOf(s.guide),
    usage: usageOf(s.reported_usage),
    resumes: str(s.resumes),
    resumed: typeof s.resumed === "boolean" ? s.resumed : null,
    freshWhy: str(s.fresh_why),
    kept: keptListOf(s.kept),
    model: str(s.model),
    effort: str(s.effort),
    modelFrom: runsOnFromOf(s.model_from),
    effortFrom: runsOnFromOf(s.effort_from),
    remoteControl: s.remote_control === true,
    remoteControlUrl: remoteControlUrlOf(s.remote_control_url),
  };
}

/**
 * Asleep on a person's own machine, which it runs on through githost's plugin: Claude Code isn't open
 * there, and githost can't start it. Nothing wakes it, so no page offers to, and what's sent to it waits.
 */
export const closedThere = (
  s: Pick<AgentSession, "state" | "runner"> | undefined,
): boolean => s?.state === "asleep" && onMachine(s.runner);

const NEXTS = ["restart", "fund", "wait", "none"] as const;

/** An asleep session's `ending` as REST says it. */
function asleepWhyOf(v: unknown): AsleepWhy | null {
  if (typeof v !== "object" || v === null) return null;
  const e = v as Json;
  const why = str(e.why);
  if (why === null) return null;
  return {
    why,
    until: time(e.until),
    next: NEXTS.find((n) => n === e.next) ?? "none",
  };
}

/** A Remote Control link as Claude Code prints it, or null: nothing else becomes a link on the page. */
export function remoteControlUrlOf(v: unknown): string | null {
  return typeof v === "string" &&
    /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,200}$/.test(v)
    ? v
    : null;
}

export function roleOf(v: unknown): Role | null {
  if (typeof v !== "object" || v === null) return null;
  const g = v as Json;
  const role = str(g.role);
  const program = str(g.program);
  const commit = str(g.commit);
  if (role === null || program === null || commit === null) return null;
  const files = Array.isArray(g.files)
    ? g.files.filter((f): f is string => typeof f === "string")
    : [];
  return { role, program, commit, files };
}

const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

/** A session's reported usage, or the agent's (its sums by model, a bare list: no activity). */
export function usageOf(v: unknown): Usage | null {
  if (typeof v !== "object" || v === null) return null;
  const u: Json = Array.isArray(v) ? { models: v } : (v as Json);
  const models = Array.isArray(u.models) ? (u.models as unknown[]) : [];
  if (Array.isArray(v) && models.length === 0) return null;
  const a = str(u.activity);
  return {
    activity: a === "working" || a === "idle" ? a : null,
    activitySince: time(u.activity_since),
    reportedAt: time(u.reported_at),
    models: models
      .filter((m): m is Json => typeof m === "object" && m !== null)
      .map((m) => ({
        model: txt(m.model, "a model"),
        uncached: num(m.uncached_input_tokens),
        cached: num(m.cached_input_tokens),
        output: num(m.output_tokens),
      })),
  };
}

/** "1.2 M", "50 k", "312": a token count as a person reads it. */
export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)} k`;
  return String(n);
}

/** Use in words, by what it costs: "180 k tokens in, 6.1 M from the cache, 50 k out". */
export function usageWords(
  used: readonly { uncached: number; cached: number; output: number }[],
): string {
  const sum = (k: "uncached" | "cached" | "output") =>
    used.reduce((a, m) => a + m[k], 0);
  return `${tokens(sum("uncached"))} tokens in, ${tokens(sum("cached"))} from the cache, ${tokens(sum("output"))} out`;
}

export function compactOf(v: unknown): Compact {
  const o = (typeof v === "object" && v !== null ? v : {}) as Json;
  return {
    state: (str(o.state) ?? "none") as CompactState,
    since: time(o.since),
    session: str(o.session),
  };
}

const agentBase = (agent: string) =>
  `/users/${encodeURIComponent(agent)}/sessions`;

/** The agent's compact state and its sessions, newest first; null when the viewer may not see them. */
export async function loadSessions(
  api: Api,
  agent: string,
): Promise<{
  compact: Compact;
  sessions: AgentSession[];
  usage: Usage | null;
  /** Null when it has no budget object at all (an older host); `budget.budget` null: no limit. */
  budget: Budget | null;
} | null> {
  try {
    const r = await api.v3<Json>(agentBase(agent));
    const list = Array.isArray(r.sessions) ? (r.sessions as Json[]) : [];
    return {
      compact: compactOf(r),
      sessions: list.map(sessionOf),
      usage: usageOf(r.reported_usage),
      budget: budgetOf(r.budget),
    };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

export const startSession = async (
  api: Api,
  agent: string,
  b: { runner: string; goal: Goal | null; message: string | null },
) =>
  sessionOf(
    await api.v3send<Json>("POST", agentBase(agent), {
      runner: b.runner,
      ...(b.goal !== null ? { goal: b.goal } : {}),
      ...(b.message !== null && b.message !== "" ? { message: b.message } : {}),
    }),
  );
export const setGoal = async (
  api: Api,
  agent: string,
  id: string,
  goal: Goal | null,
  message: string | null,
) =>
  sessionOf(
    await api.v3send<Json>(
      "PATCH",
      `${agentBase(agent)}/${encodeURIComponent(id)}`,
      { goal, ...(message !== null && message !== "" ? { message } : {}) },
    ),
  );
export const renewSession = async (
  api: Api,
  agent: string,
  id: string,
  b: { goal?: Goal | null | undefined; message: string | null },
) =>
  sessionOf(
    await api.v3send<Json>(
      "POST",
      `${agentBase(agent)}/${encodeURIComponent(id)}/renew`,
      {
        ...(b.goal !== undefined ? { goal: b.goal } : {}),
        ...(b.message !== null && b.message !== ""
          ? { message: b.message }
          : {}),
      },
    ),
  );
export const wakeSession = (api: Api, agent: string, id: string) =>
  api.v3send<Json>(
    "POST",
    `${agentBase(agent)}/${encodeURIComponent(id)}/wake`,
  );

/** The transcript's API path (the island reads it from the browser, same origin). */
export const transcriptApi = (agent: string, id: string) =>
  `/api/v3${agentBase(agent)}/${encodeURIComponent(id)}/transcript`;

export interface TranscriptPage {
  text: string;
  /** Where the next read starts; null when this page reached the end of what's stored. */
  next: number | null;
  /** How long the transcript is so far, in bytes. */
  bytes: number;
  /** This read reaches the end of a closed transcript. */
  complete: boolean;
}

/** A page of the transcript from byte `offset`; an empty page when there's none yet. */
export async function readTranscript(
  api: Api,
  agent: string,
  id: string,
  offset = 0,
): Promise<TranscriptPage> {
  try {
    const { text, headers } = await api.v3text(
      `${agentBase(agent)}/${encodeURIComponent(id)}/transcript?offset=${offset}`,
    );
    return pageOf(text, headers, offset);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404)
      return { text: "", next: null, bytes: 0, complete: false };
    throw e;
  }
}

/** The page's facts from its headers (shared with the island). */
export function pageOf(
  text: string,
  headers: Headers,
  offset: number,
): TranscriptPage {
  const link = headers.get("link") ?? "";
  const m = /<[^>]*[?&]offset=(\d+)[^>]*>;\s*rel="next"/.exec(link);
  const bytes = Number(
    headers.get("x-githost-transcript-bytes") ??
      offset + new TextEncoder().encode(text).length,
  );
  return {
    text,
    next: m !== null ? Number(m[1]) : null,
    bytes,
    complete: headers.get("x-githost-transcript-complete") === "true",
  };
}

/** Runners (the owner's: a person's or an organization's). */
export interface Runner {
  id: string;
  name: string;
  kind: string;
  capacity: number;
  owner: string;
  createdAt: number | null;
  createdBy: string | null;
  lastUsedAt: number | null;
  /** The detail's: when it last reported. */
  seenAt: number | null;
  diskFree: number | null;
  /** What stands on it, as githostd last said it, a sentence each: a permission mode it replaced, say. */
  conditions: string[];
  sessions: {
    id: string;
    agent: string;
    state: string;
    since: number | null;
    why: string | null;
  }[];
  folders: { agent: string; bytes: number; at: number | null }[];
  jobs: {
    id: string;
    kind: string;
    agent: string;
    session: string | null;
    state: string;
    tries: number;
    createdAt: number | null;
    doneAt: number | null;
    error: string | null;
  }[];
}

export function runnerOf(r: Json): Runner {
  const arr = (v: unknown) => (Array.isArray(v) ? (v as Json[]) : []);
  return {
    id: txt(r.id),
    name: txt(r.name, ""),
    kind: txt(r.kind, "local"),
    capacity: Number(r.capacity ?? 0),
    owner: txt(r.owner, ""),
    createdAt: time(r.created_at),
    createdBy: str(r.created_by),
    lastUsedAt: time(r.last_used_at),
    seenAt: time(r.seen_at),
    diskFree: typeof r.disk_free === "number" ? r.disk_free : null,
    conditions: Array.isArray(r.conditions)
      ? r.conditions.filter((c): c is string => typeof c === "string")
      : [],
    sessions: arr(r.sessions).map((s) => ({
      id: txt(s.id),
      agent: txt(s.agent),
      state: txt(s.state),
      since: time(s.since),
      why: str(s.why),
    })),
    folders: arr(r.folders).map((f) => ({
      agent: txt(f.agent),
      bytes: Number(f.bytes ?? 0),
      at: time(f.at),
    })),
    jobs: arr(r.jobs).map((j) => {
      const result = (
        typeof j.result === "object" && j.result !== null ? j.result : {}
      ) as Json;
      return {
        id: txt(j.id),
        kind: txt(j.kind),
        agent: txt(j.agent, ""),
        session: str(j.session),
        state: txt(j.state, ""),
        tries: Number(j.tries ?? 0),
        createdAt: time(j.created_at),
        doneAt: time(j.done_at),
        error: str(result.error),
      };
    }),
  };
}

/** Where an owner's runners are: a person's (`null`: the viewer) or an organization's. */
const runnersBase = (org: string | null) =>
  org === null ? "/user/runners" : `/orgs/${encodeURIComponent(org)}/runners`;

export async function listRunners(
  api: Api,
  org: string | null,
): Promise<Runner[]> {
  const r = await api.v3<Json>(runnersBase(org));
  return (Array.isArray(r.runners) ? (r.runners as Json[]) : []).map(runnerOf);
}
export const loadRunner = async (api: Api, org: string | null, id: string) =>
  runnerOf(await api.v3<Json>(`${runnersBase(org)}/${encodeURIComponent(id)}`));
export async function registerRunner(
  api: Api,
  org: string | null,
  name: string,
  capacity: number,
): Promise<{ runner: Runner; token: string }> {
  const r = await api.v3send<Json>("POST", runnersBase(org), {
    name,
    capacity,
  });
  return { runner: runnerOf(r), token: txt(r.token, "") };
}
export const setCapacity = async (
  api: Api,
  org: string | null,
  id: string,
  capacity: number,
) =>
  runnerOf(
    await api.v3send<Json>(
      "PATCH",
      `${runnersBase(org)}/${encodeURIComponent(id)}`,
      { capacity },
    ),
  );
export const removeRunner = (api: Api, org: string | null, id: string) =>
  api.v3send<void>("DELETE", `${runnersBase(org)}/${encodeURIComponent(id)}`);

/** Reported within this long: online (the runner reports every few minutes). */
export const ONLINE_MS = 10 * 60_000;
export const online = (
  r: Pick<Runner, "seenAt" | "lastUsedAt">,
  now: number,
) => {
  const t = r.seenAt ?? r.lastUsedAt;
  return t !== null && now - t < ONLINE_MS;
};

/** Where a goal's issue or file is; null for one in words alone, which has no page. */
export const goalHref = (g: Goal): string | null =>
  !("repo" in g)
    ? null
    : "number" in g
      ? issuePath(g.repo, g.number)
      : issueFilePath(g.repo, g.path);

/** What an agent spent on each goal, in dollars, as its Sessions tab lists it. */
export interface GoalSpend {
  goal: Goal;
  spent: number;
  lastAt: number;
}

/**
 * The state a session shows: an ended one that never started reads "failed to start"; a live one
 * whose agent has spent its budget, "exhausted" (it waits for funds, the cause a supervisor acts
 * on); a running one nothing hears, "unheard".
 */
export function shownState(s: AgentSession, budget?: Budget | null): string {
  if (s.state === "ended" && s.endedWhy?.startsWith("failed") === true)
    return "failed";
  if (
    budget?.exhausted === true &&
    (s.state === "running" || s.state === "asleep" || s.state === "starting")
  )
    return "exhausted";
  if (s.state === "running" && s.unheardSince !== null) return "unheard";
  return s.state;
}

/**
 * How it ended, in a person's words (@githost/auth/ending): "Stopped by ines", "Lost contact with
 * its machine", "Couldn't fetch its repository". Never the runner's text: that's `endedDetail`.
 * `renewedBy`: who started the session that renewed it (its newer session's started_by).
 */
export function endedWords(s: AgentSession, renewedBy: string | null): string {
  const why = Ending.endedOf(s.endedWhy, s.endedBy, renewedBy)?.why ?? "ended";
  return why.charAt(0).toUpperCase() + why.slice(1);
}

/** Bytes in words: "182 GB", "412 MB". */
export function bytesWords(n: number): string {
  const u = ["bytes", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return i === 0
    ? `${n} bytes`
    : `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${u[i]}`;
}

/**
 * Settings → Runners' writes: register (`new`), capacity, remove. A redirect back with a flash, or,
 * for a new runner, its token to show once in this response (never in a URL).
 */
export async function runnersPost(
  api: Api,
  org: string | null,
  form: FormData,
): Promise<
  | { redirect: string }
  | { created: Runner; token: string }
  | { formError: string }
> {
  const action = field(form, "action");
  const list =
    org === null
      ? "/settings/runners"
      : `/orgs/${encodeURIComponent(org)}/settings/runners`;
  const back = (path: string, q: Record<string, string>) => ({
    redirect: `${path}?${new URLSearchParams(q)}`,
  });
  try {
    if (action === "register") {
      const name = field(form, "name").trim();
      const capacity = Number(form.get("capacity") ?? 4);
      if (name === "")
        return {
          formError:
            "A runner needs a name: the machine's, so you know which one it is.",
        };
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64)
        return { formError: "Capacity is a whole number from 1 to 64." };
      const r = await registerRunner(api, org, name, capacity);
      return { created: r.runner, token: r.token };
    }
    const id = field(form, "id");
    if (action === "capacity") {
      const capacity = Number(form.get("capacity"));
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64)
        return back(`${list}/${encodeURIComponent(id)}`, {
          failed: "Capacity is a whole number from 1 to 64.",
        });
      const r = await setCapacity(api, org, id, capacity);
      return back(`${list}/${encodeURIComponent(id)}`, {
        done: `${r.name} runs up to ${capacity} ${capacity === 1 ? "session" : "sessions"} at once.`,
      });
    }
    if (action === "remove") {
      const name =
        field(form, "name") !== "" ? field(form, "name") : "the runner";
      await removeRunner(api, org, id);
      return back(list, {
        done: `${name} is removed. Its credential no longer works.`,
      });
    }
    return { formError: "Nothing to do." };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) throw e;
    if (action === "register") return { formError: e.message };
    return back(list, { failed: `That didn't work: ${e.message}.` });
  }
}

/** What its machine said of how it ended, for whoever asks; null when it said nothing more. */
export function endedDetail(s: AgentSession): string | null {
  if (s.state !== "ended") return null;
  return Ending.endedOf(s.endedWhy, s.endedBy, null)?.detail ?? null;
}
