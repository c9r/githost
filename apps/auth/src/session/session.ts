// The session, usage and transcript aspects' wire types: an agent's work sessions on its owner's
// runners, what they used, and what they said. A session's job queue is its runner's RunnerQueue,
// in repo; its record is here, at the agent.

import type { AgentImage } from "@githost/lib/agent-image";
import type { ModelChoice, RanOn, RunsOnFrom } from "@githost/lib/agent-model";
import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import type * as Account from "../account/account.ts";
import type * as Stop from "../stop/stop.ts";
import type * as Budget from "../budget/budget.ts";
import * as Inbound from "@githost/lib/inbound";

/** Sessions an agent keeps (newest); ended ones past it go as new ones start. */
const KEEP_SESSIONS = 200;
/** Ended sessions one start lets go, at most. */
const PRUNE_SESSIONS = 10;
/** A session list's page when none is asked, and the most it holds. */
const LIST_PAGE = 30;
const MAX_LIST_PAGE = 100;
/** Most a starter's first words (or a goal's message) may be, in characters. */
const MAX_MESSAGE = 10_000;
/** Most a goal's words may be, in characters: a sentence or a short paragraph, not a brief. */
const MAX_GOAL_TEXT = 2_000;
/** A session token lives an hour; its runner asks again. */
const SESSION_TOKEN_MS = 3_600_000;
/** A failed session/listed push is tried again after this, doubling with each failure up to the cap. */
const LISTED_RETRY_BASE_MS = 2_000;
const LISTED_RETRY_CAP_MS = 5 * 60_000;
/**
 * A stopping session still gets and verifies tokens this long after it began stopping (and a
 * retired agent's, after the retire); past it, a repeat stop ends it.
 */
const LAST_HOUR_MS = 3_600_000;
/** The harness a session runs. */
const HARNESS = "claude-code";
/** Most turns one usage report carries: the plugin's backlog after failed posts. */
const MAX_TURNS = 20;
/** Most models one usage report names, across its turns. */
const MAX_MODELS = 8;
/** The goals GET /usage/goals lists when none is asked, and the most it lists. */
const GOALS_TOP = 10;
const MAX_GOALS_TOP = 50;
/** The days GET /usage/days gives when none is asked, and the most it gives. */
const DAYS = 30;
const MAX_DAYS = 92;

type SessionState = Inbound.SessionState;

/**
 * A goal: an issue (a number in a repository), an issue file (a path in one), or words alone, and an
 * issue's or file's can carry words too. A person handing work on often has a sentence, not an issue,
 * and filing one first is a step GitHub wouldn't ask; when there is an issue it's the better goal,
 * since its comments and subscribers carry corrections (product-head, 2026-12-16).
 */
type SessionGoal =
  | {
      readonly repo: string;
      readonly number: number;
      readonly text?: string | undefined;
    }
  | {
      readonly repo: string;
      readonly path: string;
      readonly text?: string | undefined;
    }
  | { readonly text: string };

/** The most kinds of thing a rest says it's waiting on (review, check, merge, mention, call, wake…). */
const MAX_REST_ON = 16;

/**
 * A session's rest with its goal unmet: `waiting` on `on`; `idle`, nothing pending; or `stalled`,
 * nothing pending and a nudge got nothing done.
 */
interface SessionRest {
  readonly as: "waiting" | "idle" | "stalled";
  readonly on: readonly string[];
  /** People are all it waits for. */
  readonly personOnly: boolean;
  readonly at: number;
  /** When it asked to be woken, at the earliest; null: it didn't. */
  readonly wakeAt: number | null;
}

/**
 * What started a session when no one asked by hand: a mod, a repository's register.ts hook that called
 * `$.start`, as its run and what set it off. Its words are the session's message.
 */
interface SessionCause {
  readonly kind: "mod";
  /** The repository the hook ran in, `name` as owner/name. */
  readonly repo: { readonly repoId: number; readonly name: string };
  /** The hook's run there (its push-hooks runs). */
  readonly run: number;
  readonly hook: string;
  /** What set it off: GitHub's event name, its subject, and whose act it was. */
  readonly event: string;
  readonly subject: { readonly type: string; readonly id: string };
  readonly by: { readonly accountId: number; readonly login: string };
  /** It came by git, whose author lines can name anyone. */
  readonly brought: boolean;
  /** It was about a pull request from a fork. Absent: it wasn't. */
  readonly fork?: boolean;
  /** Who chose the agent, when the event named it (start: {assignee} or {reviewer}). */
  readonly picker?: { readonly accountId: number; readonly login: string };
}

/** What a mod's start was answered, kept by its key: the session started, or why not. */
interface SessionModStart {
  readonly key: string;
  readonly session: string | null;
  readonly why: string | null;
}

/** A role's guide, read from a program repository at a commit. */
interface SessionGuide {
  readonly role: string;
  /** The program's repository, `owner/name`. */
  readonly program: string;
  readonly commit: string;
  readonly text: string;
  /** It was longer than the limit, and cut. */
  readonly cut: boolean;
  /** The files it was assembled from, in order. */
  readonly files: readonly string[];
  /**
   * When it was set: the session's startedAt when it came with the start, else in ms and strictly
   * later than the last (MAX(now, last + 1)), so a plugin that says each setAt once says a recast
   * within the same millisecond too.
   */
  readonly setAt: number;
  readonly setBy: number;
}

/** PUT /stop's answer: the stop that stands, and the session it's ending, if the agent has one. */
interface SessionStopped {
  readonly stopped: Stop.Said;
  readonly session: {
    readonly id: string;
    readonly state: SessionState;
  } | null;
}

/** A session as the agent's record keeps it. */
interface SessionView {
  readonly id: string;
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly harness: string;
  readonly state: SessionState;
  readonly since: number;
  readonly startedAt: number;
  readonly startedBy: number;
  readonly goal: SessionGoal | null;
  readonly message: string | null;
  /** The session this one renewed (a fresh start). */
  readonly renews: string | null;
  /** The stopped session whose conversation this one resumes. */
  readonly resumes: string | null;
  /** Whether it did: null until its runner answers, or when it resumes none. */
  readonly resumed: boolean | null;
  readonly freshWhy: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly endedAt: number | null;
  readonly endedWhy: string | null;
  /** Running, but nothing takes its deliveries (since when). */
  readonly unheardAt: number | null;
  /** Why its runner last refused to wake it, while it's asleep. */
  readonly wakeRefused: string | null;
  /**
   * Asleep on its owner's Claude limit until then (ms): nothing wakes it before, and githost wakes it
   * then to carry on. Null otherwise.
   */
  readonly waitsUntil: number | null;
  /** Whether it runs under Remote Control: its runner has said its link. */
  readonly remoteControl: boolean;
  /**
   * Its Remote Control link (`https://claude.ai/code/…`), only for the person whose Claude login it
   * runs on, the one person it opens for (session-ops.ts withLink). Null for anyone else, or without one.
   */
  readonly remoteControlUrl: string | null;
  /**
   * The model it runs on and its effort, as it was started, and where each came from. Null until its
   * start is prepared, and for one from before githost recorded them.
   */
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelFrom: RunsOnFrom | null;
  readonly effortFrom: RunsOnFrom | null;
  /**
   * What its newest answer really ran on, which can differ: a harness may run a level it doesn't know
   * as another, and another model may answer. Null until its runner has said.
   */
  readonly ran: RanOn | null;
  /**
   * What it can't get past by itself, while that lasts: its last turn failed for good (`turn`), its
   * runner refused to wake it (`wake-refused`), or it never got going (`start`), with the runner's own
   * words and when. Null otherwise.
   */
  readonly failed: SessionFailed | null;
  readonly goalSetAt: number;
  readonly goalSetBy: number;
  readonly goalVersion: number;
  readonly endedBy: number | null;
  /** A mod's start: which, and what set it off. Null for a start by hand. */
  readonly cause: SessionCause | null;
  /** Who last woke it, and when ("Woken by …"); null until something does. */
  readonly wokenBy: number | null;
  readonly wokenAt: number | null;
  /**
   * What they wrote that woke it; null when it wasn't a comment or review. Its repository may be one
   * the reader can't see: show it only to someone who reads that repository.
   */
  readonly wokenFrom: Inbound.WakeFrom | null;
  readonly kept: readonly Inbound.KeptWork[] | null;
  readonly guide: SessionGuide | null;
}

/** Why a session can't go on by itself, as its supervisors read it (the home's session moments). */
type SessionFailedWhy = "turn" | "wake-refused" | "start";

interface SessionFailed {
  readonly why: SessionFailedWhy;
  /** The runner's own words, at most MAX_FAILED_DETAIL characters; null when none. */
  readonly detail: string | null;
  readonly at: number;
}

const MAX_FAILED_DETAIL = 200;

/** The runner's own words, cut to MAX_FAILED_DETAIL; null when there are none. */
const wordsOf = (text: string): string | null =>
  text === "" ? null : text.slice(0, MAX_FAILED_DETAIL);

/**
 * A refused wake's why (RunnerQueue's "failed: …") as its supervisors read it: its last turn, which
 * githostd says as "its last turn failed: …", or its runner's refusal.
 */
function refusalOf(why: string): Omit<SessionFailed, "at"> {
  const text = why.replace(/^failed: /, "");
  const turn = /^its last turn failed: ?/;
  return turn.test(text)
    ? { why: "turn", detail: wordsOf(text.replace(turn, "")) }
    : { why: "wake-refused", detail: wordsOf(text) };
}

/**
 * Whether a live session is asleep only for want of budget: its last turn, or a wake, was refused
 * because the budget was spent (claude-ops' SPENT, as a container's turn fails on it). Funding it, or
 * starting it again once funded, wakes it where it stopped (githost#126).
 */
function waitsOnBudget(
  session: Pick<SessionView, "state" | "wakeRefused">,
): boolean {
  return (
    session.state === "asleep" &&
    session.wakeRefused !== null &&
    /budget is spent/i.test(session.wakeRefused)
  );
}

/** What a session can't get past by itself, while that lasts (SessionView.failed). */
function failedOf(
  session: Pick<
    SessionView,
    "state" | "wakeRefused" | "since" | "endedWhy" | "endedAt"
  >,
): SessionFailed | null {
  if (session.state === "asleep" && session.wakeRefused !== null)
    return { ...refusalOf(session.wakeRefused), at: session.since };
  if (
    session.state === "ended" &&
    session.endedWhy?.startsWith("failed: ") === true
  )
    return {
      why: "start",
      detail: wordsOf(session.endedWhy.slice("failed: ".length)),
      at: session.endedAt ?? session.since,
    };
  return null;
}

/** What lists show of an agent's session. */
interface SessionCompact {
  readonly state: SessionState | "unheard" | "none";
  readonly since: number | null;
  readonly session: string | null;
}

/** POST /session: start the agent's session. */
interface SessionStartBody {
  /** The runner; null: the owner's pick. */
  readonly runner: string | null;
  readonly goal: SessionGoal | null;
  readonly message: string | null;
  /** The role to read from `program`; null: none. */
  readonly role: { readonly program: string; readonly role: string } | null;
  /** The repositories the runner clones, `owner/name` each (parseRepos); left out: the goal's. */
  readonly repos?: readonly string[] | undefined;
  /** End a live session and start a new one in its folder. */
  readonly fresh: boolean;
  /** Resume the last stopped session's conversation, if it can. */
  readonly resume: boolean;
  /**
   * In githost's own container: its size from this start on (lib's agent-size.ts). Left out, it keeps
   * the size it has, the smallest for a new one. Refused for a start on a computer.
   */
  readonly size?: AgentSize | undefined;
  /**
   * In githost's own container: what it runs from this start on (lib's agent-image.ts). Left out, it
   * keeps the image it has, the standard one for a new one. Refused for a start on a computer.
   */
  readonly image?: AgentImage | undefined;
  /**
   * Whether the agent's sessions run under Remote Control, so its owner can talk to it live from the
   * Claude app, from this start on: true turns it on, false off. Left out, it keeps what it has (off
   * for a new one). Only the person whose Claude login it runs on turns it on; any person who may start
   * the agent turns it off. Such a session runs on that login rather than through githost's door, so
   * its spend is counted from its usage reports, after the fact: a turn can go past the budget before
   * it's stopped.
   */
  readonly remoteControl?: boolean | undefined;
  /**
   * The model it runs on and how hard it thinks, from this start on, in its harness's own words (lib's
   * agent-model.ts). Left out, each keeps what was chosen for it; null chooses nothing, and with
   * nothing chosen it's its role's file's, else its maker's, else githost's default.
   */
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/**
 * What an agent may start agents on, from its grant (#236): model names matched exactly, and the most
 * effort; null in either: any.
 */
interface SessionModelLimit {
  readonly models: readonly string[] | null;
  readonly effort: string | null;
}

/** PUT /session/model: choose either for its next session; null: choose nothing. Left out: as it was. */
interface SessionModelBody {
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/** What a start or recast still has to do from the agent's queue: its role's guide to read, its runner's job to queue. */
type SessionPending = "guide" | "runner";

/**
 * POST /session's and PUT /session/role's answer: the session, what's still `pending` for it (none
 * once it's all done), and whether this was the same start asked again (`again`), answered with the
 * session it started.
 */
interface SessionStarted extends SessionView {
  readonly pending: readonly SessionPending[];
  readonly again: boolean;
}

/** PUT /session/goal. */
interface SessionGoalBody {
  readonly goal: SessionGoal | null;
  readonly message: string | null;
}

/** PUT /session/role. */
interface SessionRoleBody {
  readonly role: { readonly program: string; readonly role: string } | null;
}

/**
 * GET /session/reach, at the agent: what a comment box needs of it, by id (a front resolves
 * logins, the viewer's and the agent's roles on the comment's repository, and the goal's title).
 */
interface SessionReach {
  readonly ownerId: number;
  /** The account that made it (a person, an org's member, or an agent); null if unknown. */
  readonly creatorId: number | null;
  /** Its chain, creator first. */
  readonly chain: readonly number[];
  /** What its grant keeps its work to, whatever its role somewhere; null: no grant limits it. */
  readonly grant: {
    /** Repository ids, or every one it reaches. */
    readonly repos: readonly number[] | "all";
    readonly refs: readonly string[] | null;
    readonly paths: readonly string[] | null;
  } | null;
  /** Its live session's state and goal, and whether it's on a person's own machine; null when none is live. */
  readonly session: {
    readonly state: SessionState;
    readonly goal: SessionGoal | null;
    readonly machine: boolean;
  } | null;
  /** Its budget is spent: nothing reaches it until it's funded. */
  readonly exhausted: boolean;
  /** The viewer is its person owner or in its chain: they may start and fund it. */
  readonly manage: boolean;
  /**
   * The viewer may read its sessions, so how it stands is theirs to know from any repository. Where
   * false, a front shows it only on a repository the agent works in.
   */
  readonly sees: boolean;
}

/**
 * A line the agent hears in its Inbox (the gateway's events/goal.ts and sessions-routes.ts setRole):
 * its live session's goal or role set anew by someone else. One delivery, reason `goal`, subject the
 * session; its event id makes a retried send land once.
 */
type SessionLine =
  | {
      readonly kind: "goal";
      readonly session: string;
      /** The goal's version after the change: the event's and the slot state's. */
      readonly version: number;
      /** The goal now and before, as goalKey says them ("" for none). */
      readonly now: string;
      readonly was: string;
      readonly by: number;
      readonly at: number;
    }
  | {
      readonly kind: "role";
      readonly session: string;
      /** The role set; null when it was cleared. */
      readonly role: string | null;
      /** `role@commit` now ("" for none), and the role before ("" for none). */
      readonly now: string;
      readonly was: string;
      readonly by: number;
      readonly at: number;
    };

/** POST /session/undo. */
interface SessionUndoBody {
  readonly session: string;
  readonly why: string;
}

/** GET /session/list?before=&limit=. */
/** What one session used, and is doing. */
interface SessionUsage {
  readonly activity: UsageActivity;
  /** Since when it has been doing that. */
  readonly activitySince: number;
  /** Its latest turn's own time. */
  readonly activityAt: number;
  readonly models: readonly UsageModelTokens[];
}

/** The session that renewed another (a fresh start from it). */
type SessionRenewedBy = {
  readonly id: string;
  readonly startedAt: number;
  readonly startedBy: number;
};

/**
 * A session with its usage (null until it reports) and the session that renewed it (null: none):
 * GET /session/:id, and each in GET /session/list.
 */
interface SessionDetail extends SessionView {
  readonly usage: SessionUsage | null;
  readonly renewedBy: SessionRenewedBy | null;
}

interface SessionList {
  readonly sessions: readonly SessionDetail[];
  /** The model and effort chosen for it, which its next session starts on; null where nobody chose. */
  readonly chosen: ModelChoice;
  readonly next: number | null;
  /** Retention let sessions started at or before this go (KEEP_SESSIONS); null while none has. */
  readonly prunedBefore: number | null;
}

/** GET /session/token's answer, to the session's runner. */
type SessionToken =
  | { readonly token: string; readonly expiresAt: number }
  | { readonly refused: "no-session" | "ended" };

/**
 * GET /session/start-of, at the agent, for its owner's POST /runner/start-secrets: what decides which
 * codespace secrets its container's start gets (program projects/keys/notebooks/codespace-secrets.md).
 */
interface SessionStartOf {
  /** The person it answers to: the top of its chain, else its owner (ending-ops' personOf). */
  readonly personId: number;
  /** Who caps its role, nearest first, as its seals carry them (AgentsSql's tree). */
  readonly chain: readonly number[];
  /** The repository its open session's goal names, `owner/name`; null for words alone. */
  readonly repo: string | null;
  readonly remoteControl: boolean;
  readonly remoteControlBy: number | null;
}

/** GET /session/ends's answer, to its owner's runner: since when the agent shouldn't be running, each null if it may. */
interface SessionEnds {
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly stoppedAt: number | null;
  /** Its budget ran out, and hasn't been added to since. */
  readonly spentAt: number | null;
  /**
   * Who turned its Remote Control on (SessionStartBody.remoteControl), as of now; null while it's off.
   * The Claude login store asks on every call and gives the login only when this is the login's own
   * person, so turning it off, or a login seeded by someone else, cuts it at once.
   */
  readonly remoteControlBy: number | null;
  /** Whether its Remote Control is on: `remoteControlBy !== null`. */
  readonly remoteControl: boolean;
  /**
   * The person it answers to: the top of its chain, else its owner. Its Remote Control login is that person's
   * user secret (REMOTE_CONTROL_CREDENTIALS_JSON), given only when `remoteControlBy` is this person too.
   */
  readonly personId: number;
}

/** POST /session/moved: the queue message, as the consumer passes it on. */
type SessionMovedBody = Inbound.SessionMovedMessage;

/** POST /session/wake-check. */
interface SessionWakeCheckBody {
  /** Who caused what waits, oldest first; empty when no one did. */
  readonly authors: readonly number[];
  /** What the first of them wrote, when it was a comment or review. */
  readonly from?: Inbound.WakeFrom | undefined;
  /** The newest its owner, or someone in its chain, addressed to it: what starts it again once canceled. */
  readonly asked?: Inbound.WakeAsked | undefined;
  readonly at: number;
}

/** The agent as a runner's job names it (RunnerQueue's JobAgent): its folder's name, git identity, whether it has a budget, and whether it runs under Remote Control. */
interface SessionJobAgent {
  readonly login: string;
  readonly name: string;
  readonly email: string;
  readonly budget: boolean;
  /** Its sessions run under Remote Control (SessionStartBody.remoteControl); absent: they don't. */
  readonly remote_control?: true | undefined;
  /** What its session runs on, in its harness's own words; absent: the runner's own setting. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

/** POST /session/wake-check's answer. */
type SessionWakeCheck =
  | {
      readonly wake: true;
      readonly runner: string;
      readonly session: string;
      /** The agent's owner, whom its runner's queue checks the job against. */
      readonly ownerId: number;
      /** The agent as its runner's job names it: its login and git identity. */
      readonly agent: SessionJobAgent;
    }
  | {
      readonly wake: false;
      /**
       * `running`: nothing takes its deliveries, so it's marked unheard; never woken twice.
       * `waiting`: asleep on its owner's Claude limit, until githost wakes it when that resets.
       * `started`: its session was canceled, and a new one goes on with the conversation: its start
       * queues its own runner's job.
       */
      readonly why: "no-session" | "budget" | "running" | "waiting" | "started";
    };

/** POST /session/covered's answer: whether a budget with something left covers the agent. */
interface SessionCovered {
  readonly covered: boolean;
}

/** POST /session/heard. */
interface SessionHeardBody {
  readonly at: number;
  /** Nothing has listened for a while, as of `at`; absent: something took its deliveries then. */
  readonly gone?: true | undefined;
}

/**
 * PUT /session/listed, at the owner: an agent's compact state and the runner its live session is on,
 * from its own object's queue (session/listed), with the generation it was read at: for the owner's
 * RunnerPlacement alone. It retires with step 5/6, when placement moves onto run transitions; the
 * owner's lists read each agent's state from its home Tenant's listing, so no field goes back here.
 */
interface SessionListedBody {
  readonly agentId: number;
  readonly generation: number;
  readonly compact: SessionCompact;
  /** The runner its live session (starting, running, asleep) is on; null when none is live. */
  readonly runner: string | null;
}

/**
 * An agent's machine as its owner's list keeps it (program#394: a codespace, in GitHub's terms): the
 * container githost runs it in, which only an agent that has run in githost's own container has.
 */
interface SessionMachineListed {
  /** Its container's size, as its last start left it. */
  readonly size: AgentSize;
  /** Whose Claude login it runs on (Remote Control's setBy): then only they may open it. Null: nobody's. */
  readonly loginOf: number | null;
  /** The repository its last start in a container was for; null: a goal in words. */
  readonly repoId: number | null;
  /** Its state as last told (a transition's, never asked for); null before any was. */
  readonly state: MachineState | null;
  /** When that state began, ms. */
  readonly since: number | null;
  /** The idle timeout githostd runs it with, in minutes: 0 never shuts for idleness; null: not said. */
  readonly idleMinutes: number | null;
}

/** An agent's machine as its own Account keeps it. */
interface SessionMachine {
  /** Null: it has no machine (never ran in githost's container, or its last start was on a computer). */
  readonly size: AgentSize | null;
  readonly state: MachineState | null;
  readonly since: number | null;
  readonly idleMinutes: number | null;
  readonly repoId: number | null;
}

/** GET /codespace, at the agent, for one who may open its machine: the machine as last told. */
interface SessionCodespace {
  readonly agentId: number;
  readonly ownerId: number;
  readonly displayName: string;
  readonly createdAt: number;
  readonly session: SessionCompact;
  readonly machine: SessionMachineListed;
  /** Its tunnel tokens, asked for (`?internal=1`, gh's connect) by one who may open it; else null. */
  readonly tunnel?: SessionCodespaceTunnel | null;
}

/** A codespace's tunnel tokens (tunnel-token.ts): for the relay, and for the management routes. */
interface SessionCodespaceTunnel {
  readonly connect: string;
  readonly ports: string;
  readonly expiresAt: number;
}

/** A stop as the owner's list shows it (its home Tenant's listing): when, whose login, why in their words. */
interface SessionListedStop {
  readonly at: number;
  readonly by: string;
  readonly why: string;
}

type UsageActivity = "working" | "idle";

/** Token counts, by what they cost: read afresh, read from the cache, and written. */
interface UsageTokens {
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}

interface UsageModelTokens extends UsageTokens {
  readonly model: string;
}

/** One model's use in a turn or a call, in the Messages API's terms. */
interface UsageTurnTokens {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  /** The part of `cacheCreation` written to the one-hour cache, which costs more. */
  readonly cacheCreation1h: number;
}

/** One turn as the plugin reports it. */
interface UsageTurn {
  /** The plugin's id for the turn: a retry reuses it. */
  readonly turn: string;
  readonly state: UsageActivity;
  readonly at: number;
  readonly usage: readonly UsageTurnTokens[];
}

/** POST /session/usage. */
interface UsageBody {
  readonly session: string;
  readonly turns: readonly UsageTurn[];
}

/** POST /session/usage's answer. */
interface UsageRecorded {
  /** The budget the agent spends from, after the report. */
  readonly budget: Budget.State;
  /** Who last lowered it, and when; null when nobody has. */
  readonly lowered: Budget.Lowered | null;
}

/** What an agent spent on one goal (goalKey), in micro-dollars: each turn credited when reported. */
interface UsageGoalSpend {
  /** `owner/name#12` or `owner/name:path`. */
  readonly goal: string;
  readonly microUsd: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

/**
 * GET /usage/goals?limit=: the agent's spend by what its sessions were set on, the top `limit`, and the
 * rest summed. A turn counts for the goal its session had when it was reported: one changed mid-turn
 * counts for the new one. What it spent with no goal is `notSaid`: nobody said what it was for.
 */
interface UsageGoals {
  /** The goals it spent most on, most first. */
  readonly goals: readonly UsageGoalSpend[];
  /** What it spent on every goal after those. */
  readonly others: number;
  /** What it spent with no goal set. */
  readonly notSaid: number;
  /** All it spent, as its turns were priced. */
  readonly total: number;
}

/** What an agent used and spent on a day (UTC, `YYYY-MM-DD`). */
interface UsageDay {
  readonly day: string;
  readonly microUsd: number;
  readonly models: readonly UsageModelTokens[];
}

/** GET /usage/days?days=: the days with any use among the last `days`, newest first. */
interface UsageDays {
  readonly days: readonly UsageDay[];
}

/** What an owner's list shows of an agent's usage, and of its live session. */
interface UsageListed {
  readonly tokens: UsageTokens;
  readonly activity: UsageActivity | null;
  readonly activitySince: number | null;
}

/** PUT /transcripts/:session: where a part would start. */
interface TranscriptCheckBody {
  readonly start: number;
  readonly length: number;
}

/**
 * Why a part isn't taken. `not-chosen`: the agent's own session on a person's machine, whose person
 * hasn't said its transcripts go to githost (requirements §7); it stays on the machine.
 */
type TranscriptRefusal = "closed" | "too-big" | "no-session" | "not-chosen";

/** PUT's answer: go ahead, or the bytes already held. */
type TranscriptCheck =
  | { readonly ok: true }
  | { readonly have: number }
  | { readonly refused: TranscriptRefusal };

/** POST /transcripts/:session?start=&final= takes the part's bytes as the body; its answer. */
type TranscriptAppended =
  | { readonly bytes: number; readonly final: boolean }
  | { readonly have: number }
  | { readonly refused: TranscriptRefusal };

/** GET /transcripts/:session?from=: a page of the transcript, as JSON lines. */
interface TranscriptPage {
  readonly from: number;
  readonly text: string;
  /** The `from` for the next page; null: the end so far. */
  readonly next: number | null;
  readonly final: boolean;
}

/**
 * Where a session's whole transcript stands (GET /transcripts/:session/whole, program#390): ready to
 * read (its bytes from `from` to `to`; `objectKey` null when it has none), or being assembled, `done`
 * of `of` bytes so far, or failed.
 */
type TranscriptWholeState =
  | {
      readonly ready: true;
      readonly objectKey: string | null;
      readonly from: number;
      readonly to: number;
      readonly final: boolean;
    }
  | {
      readonly ready: false;
      readonly done: number;
      readonly of: number;
      readonly failed: string | null;
    };

/** A session's address: its agent and its id. */
interface SessionRef {
  readonly accountId: number;
  readonly id: string;
}

/** What a start records: the session, starting, and who started it with what. */
interface SessionDef extends SessionRef {
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly startedBy: number;
  readonly goal: SessionGoal | null;
  readonly message: string | null;
  readonly renews: string | null;
  readonly resumes: string | null;
  /** A mod's start; left out, by hand. */
  readonly cause?: SessionCause | null | undefined;
  /** githost's own door counts its calls to Claude. */
  readonly metered: boolean;
  /** What was chosen for it; what wasn't is filled in as its start is prepared (fillRunsOn). */
  readonly chosen?: ModelChoice | undefined;
}

/** The SQL row (migrations/session/0001-initial.sql), its guide's columns joined, `g`-prefixed. */
type SessionRow = {
  readonly accountId: number;
  readonly id: string;
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly harness: string;
  readonly state: string;
  readonly since: number;
  readonly startedAt: number;
  readonly startedBy: number;
  readonly goal: string | null;
  readonly message: string | null;
  readonly renews: string | null;
  readonly resumes: string | null;
  readonly resumed: number | null;
  readonly freshWhy: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly endedAt: number | null;
  readonly endedWhy: string | null;
  readonly unheardAt: number | null;
  readonly goalSetAt: number;
  readonly goalSetBy: number;
  readonly goalVersion: number;
  readonly endedBy: number | null;
  readonly wokenBy: number | null;
  readonly wokenAt: number | null;
  readonly wokenFrom: string | null;
  readonly kept: string | null;
  readonly lastMoveSeq: number;
  readonly wakeRefused: string | null;
  readonly cause: string | null;
  readonly waitsUntil: number | null;
  readonly remoteControlUrl: string | null;
  readonly activity: string | null;
  readonly activitySince: number | null;
  readonly activityAt: number | null;
  readonly metered: number;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelFrom: string | null;
  readonly effortFrom: string | null;
  readonly ranModel: string | null;
  readonly ranEffort: string | null;
  readonly gRole: string | null;
  readonly gProgram: string | null;
  readonly gCommit: string | null;
  readonly gFiles: string | null;
  readonly gCut: number | null;
  readonly gText: string | null;
  readonly gSetAt: number | null;
  readonly gSetBy: number | null;
};

/** A session as kept: its view, and the last move seq applied to it. */
interface SessionVal extends SessionView {
  readonly accountId: number;
  /** Its Remote Control link as kept, whoever reads: the view's is only for the login's person. */
  readonly link: string | null;
  readonly lastMoveSeq: number;
  /** What it's doing, as last heard; null: nothing heard yet. */
  readonly doing: SessionDoing | null;
  /** githost's own door counts its calls to Claude. */
  readonly metered: boolean;
}

/** What a session is doing, since when, and as of when by its own clock. */
interface SessionDoing {
  readonly activity: UsageActivity;
  readonly activitySince: number;
  readonly activityAt: number;
}

const STATES: readonly SessionState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
];

const isSessionState = (value: unknown): value is SessionState =>
  STATES.some((s) => s === value);

/** Most repositories a start names. */
const MAX_REPOS = 10;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * A start's `repos`: undefined when left out, or the message why it isn't a list to clone. The runner
 * clones each into a folder of the repository's own name and skips one that's there, so two of one
 * name would leave the second out without a word: they're refused here.
 */
function parseRepos(v: unknown): readonly string[] | string | undefined {
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > MAX_REPOS ||
    !v.every(
      (r): r is string =>
        typeof r === "string" && REPO.test(r) && !r.includes(".."),
    )
  )
    return `repos is a list of at most ${String(MAX_REPOS)} repositories, each "owner/name"`;
  const folders = new Map<string, string>();
  for (const repo of v) {
    const folder = repo.slice(repo.indexOf("/") + 1).toLowerCase();
    const other = folders.get(folder);
    if (other !== undefined && other.toLowerCase() !== repo.toLowerCase())
      return `repos: ${other} and ${repo} would be cloned into one folder, so name one of them`;
    folders.set(folder, other ?? repo);
  }
  return [...folders.values()];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const OWNER_NAME = /^[^/\s]+\/[^/\s]+$/;

/** A goal as a body or a row gives it, or undefined when it isn't one. */
function readGoal(value: unknown): SessionGoal | undefined {
  if (!isRecord(value)) return undefined;
  const { repo, number, path, text } = value;
  if (
    text !== undefined &&
    (typeof text !== "string" ||
      text.trim() === "" ||
      text.length > MAX_GOAL_TEXT)
  )
    return undefined;
  const words = text === undefined ? {} : { text };
  if (repo === undefined && number === undefined && path === undefined)
    return text === undefined ? undefined : { text };
  if (typeof repo !== "string" || !OWNER_NAME.test(repo)) return undefined;
  if (
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number >= 1 &&
    path === undefined
  )
    return { repo, number, ...words };
  if (
    typeof path === "string" &&
    path !== "" &&
    path.length <= 500 &&
    number === undefined
  )
    return { repo, path, ...words };
  return undefined;
}

/** The repository a goal names; undefined for words alone. */
const goalRepo = (goal: SessionGoal): string | undefined =>
  "repo" in goal ? goal.repo : undefined;

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** One kept repository's work, as lib's Inbound says it. */
function readKept(value: unknown): Inbound.KeptWork | undefined {
  if (!isRecord(value)) return undefined;
  const { repo, repository, ref, sha, result, notes } = value;
  if (
    typeof repo !== "string" ||
    !(repository === undefined || isNullableString(repository)) ||
    !isNullableString(ref) ||
    !isNullableString(sha) ||
    !(
      result === null ||
      result === "nothing" ||
      result === "skipped" ||
      result === "failed"
    ) ||
    !Array.isArray(notes)
  )
    return undefined;
  const lines = notes.filter((n): n is string => typeof n === "string");
  if (lines.length !== notes.length) return undefined;
  return {
    repo,
    repository: repository ?? null,
    ref,
    sha,
    result,
    notes: lines,
  };
}

function decodeKept(text: string): Inbound.KeptWork[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const kept = list.flatMap((k) => {
    const read = readKept(k);
    return read === undefined ? [] : [read];
  });
  if (!Array.isArray(value) || kept.length !== list.length)
    throw new Error("session row: malformed kept");
  return kept;
}

function decodeFiles(text: string): string[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const files = list.filter((f): f is string => typeof f === "string");
  if (!Array.isArray(value) || files.length !== list.length)
    throw new Error("session row: malformed guide files");
  return files;
}

function guideOfRow(row: SessionRow): SessionGuide | null {
  if (
    row.gRole === null ||
    row.gProgram === null ||
    row.gCommit === null ||
    row.gFiles === null ||
    row.gCut === null ||
    row.gText === null ||
    row.gSetAt === null ||
    row.gSetBy === null
  )
    return null;
  return {
    role: row.gRole,
    program: row.gProgram,
    commit: row.gCommit,
    text: row.gText,
    cut: row.gCut !== 0,
    files: decodeFiles(row.gFiles),
    setAt: row.gSetAt,
    setBy: row.gSetBy,
  };
}

/** A row as a session; one that doesn't decode throws rather than pass for one. */
function fromSessionRow(row: SessionRow): SessionVal {
  if (!isSessionState(row.state)) throw new Error("session row: bad state");
  const goal = row.goal === null ? null : readGoal(JSON.parse(row.goal));
  if (goal === undefined) throw new Error("session row: malformed goal");
  return {
    accountId: row.accountId,
    id: row.id,
    runner: row.runner,
    runnerOwnerId: row.runnerOwnerId,
    harness: row.harness,
    state: row.state,
    since: row.since,
    startedAt: row.startedAt,
    startedBy: row.startedBy,
    goal,
    message: row.message,
    renews: row.renews,
    resumes: row.resumes,
    resumed: row.resumed === null ? null : row.resumed !== 0,
    freshWhy: row.freshWhy,
    nativeId: row.nativeId,
    workdir: row.workdir,
    endedAt: row.endedAt,
    endedWhy: row.endedWhy,
    unheardAt: row.unheardAt,
    wakeRefused: row.wakeRefused,
    waitsUntil: row.waitsUntil,
    remoteControl: row.remoteControlUrl !== null,
    remoteControlUrl: null,
    link: row.remoteControlUrl,
    model: row.model,
    effort: row.effort,
    // The table's CHECK keeps these to RunsOnFrom.
    modelFrom: row.modelFrom as RunsOnFrom | null,
    effortFrom: row.effortFrom as RunsOnFrom | null,
    ran:
      row.ranModel === null
        ? null
        : { model: row.ranModel, effort: row.ranEffort },
    goalSetAt: row.goalSetAt,
    goalSetBy: row.goalSetBy,
    goalVersion: row.goalVersion,
    endedBy: row.endedBy,
    wokenBy: row.wokenBy,
    wokenAt: row.wokenAt,
    wokenFrom: wokenFromOf(row.wokenFrom),
    kept: row.kept === null ? null : decodeKept(row.kept),
    guide: guideOfRow(row),
    lastMoveSeq: row.lastMoveSeq,
    doing:
      (row.activity === "working" || row.activity === "idle") &&
      row.activitySince !== null &&
      row.activityAt !== null
        ? {
            activity: row.activity,
            activitySince: row.activitySince,
            activityAt: row.activityAt,
          }
        : null,
    metered: row.metered === 1,
    cause: row.cause === null ? null : (JSON.parse(row.cause) as SessionCause),
    failed: failedOf({ ...row, state: row.state }),
  };
}

/** The comment or review a row says woke it; null for none, or for one that doesn't read. */
function wokenFromOf(text: string | null): Inbound.WakeFrom | null {
  const v: unknown = text === null ? null : JSON.parse(text);
  return Inbound.isWakeFrom(v) ? v : null;
}

/** The wire view of a kept session: never its row's bookkeeping. */
function viewOfSession(session: SessionVal): SessionView {
  return {
    id: session.id,
    runner: session.runner,
    runnerOwnerId: session.runnerOwnerId,
    harness: session.harness,
    state: session.state,
    since: session.since,
    startedAt: session.startedAt,
    startedBy: session.startedBy,
    goal: session.goal,
    message: session.message,
    renews: session.renews,
    resumes: session.resumes,
    resumed: session.resumed,
    freshWhy: session.freshWhy,
    nativeId: session.nativeId,
    workdir: session.workdir,
    endedAt: session.endedAt,
    endedWhy: session.endedWhy,
    unheardAt: session.unheardAt,
    wakeRefused: session.wakeRefused,
    waitsUntil: session.waitsUntil,
    remoteControl: session.remoteControl,
    remoteControlUrl: session.remoteControlUrl,
    model: session.model,
    effort: session.effort,
    modelFrom: session.modelFrom,
    effortFrom: session.effortFrom,
    ran: session.ran,
    failed: session.failed,
    goalSetAt: session.goalSetAt,
    goalSetBy: session.goalSetBy,
    goalVersion: session.goalVersion,
    endedBy: session.endedBy,
    wokenBy: session.wokenBy,
    wokenAt: session.wokenAt,
    wokenFrom: session.wokenFrom,
    kept: session.kept,
    guide: session.guide,
    cause: session.cause,
  };
}

/** Is the session live: starting, running or asleep (the one an agent may have)? */
const isLive = (state: SessionState): boolean =>
  state === "starting" || state === "running" || state === "asleep";

/** The compact states a list shows. */
const COMPACT_STATES: readonly SessionCompact["state"][] = [
  ...STATES,
  "unheard",
  "none",
];

const isCompactState = (value: unknown): value is SessionCompact["state"] =>
  COMPACT_STATES.some((s) => s === value);

/** The agent's SessionState row (one per agent): its compact state and its marks. */
type SessionStateRow = {
  readonly accountId: number;
  readonly state: string;
  readonly since: number | null;
  readonly session: string | null;
  readonly heardAt: number;
  readonly prunedBefore: number | null;
  readonly listedGeneration: number;
  readonly listedDirty: number;
  /** What its home was last told stopped it, as JSON. */
  readonly stopped: string | null;
  /** Since when a spent budget keeps it from waking for what waits for it. */
  readonly heldAt: number | null;
};

/** A compact state's columns, as SessionState and SessionListed keep them. */
type SessionCompactRow = {
  readonly state: string;
  readonly since: number | null;
  readonly session: string | null;
};

/** A compact state as a row keeps it. */
function compactOfRow(row: SessionCompactRow): SessionCompact {
  if (!isCompactState(row.state)) throw new Error("session: bad compact state");
  return { state: row.state, since: row.since, session: row.session };
}

/**
 * May a token stand for `session` of `agent` at `now`? While the session isn't ended: stopping still
 * may, so its runner pushes the work home with it, but only for LAST_HOUR_MS after it began stopping
 * (its `since`), so a runner that never finishes a stop can't mint forever. A revoked agent's may
 * not, and a retired agent's stopping session may for LAST_HOUR_MS after the retire.
 */
function mayHoldToken(
  agent: Account.Val,
  session: SessionVal | undefined,
  now: number,
): boolean {
  if (agent.type !== "Bot" || session === undefined) return false;
  if (session.state === "ended") return false;
  if (session.state === "stopping" && now - session.since >= LAST_HOUR_MS)
    return false;
  if (agent.retiredAt !== null)
    return session.state === "stopping" && now - agent.retiredAt < LAST_HOUR_MS;
  return agent.revokedAt === null;
}

/**
 * May `session` of `agent` sign a browser in, or a browser it signed in see a page, at `now`? Only
 * while it runs: starting, running or asleep between turns. Not once it's stopping (unlike a token,
 * which pushes the work home then), ended, or its agent revoked or retired (docs/api/runners.md).
 */
function mayBrowse(
  agent: Account.Val,
  session: SessionVal | undefined,
  now: number,
): boolean {
  return (
    agent.type === "Bot" &&
    session !== undefined &&
    (session.state === "starting" ||
      session.state === "running" ||
      session.state === "asleep") &&
    agent.retiredAt === null &&
    agent.revokedAt === null &&
    mayHoldToken(agent, session, now)
  );
}

/**
 * How long a running session goes untaking its deliveries before whoever answers for it hears: a guess
 * until "session/unheard: cleared" (session-sql.ts logUnheard) has measured how long these last.
 */
const UNHEARD_TOLD_MS = 10 * 60_000;

/** The wait before a session/listed push's next try, after `attempt` failures before this one. */
function listedRetryMs(attempt: number): number {
  return Math.min(
    LISTED_RETRY_BASE_MS * 2 ** Math.min(attempt, 20),
    LISTED_RETRY_CAP_MS,
  );
}

/**
 * A goal as one comparable string: `owner/name#12`, `owner/name:path`, its words alone on one line in
 * double quotes (at most GOAL_KEY_TEXT inside them; no login starts with a quote, so a reader tells
 * words from a repository's key by it), or "" for none (goalKey). An issue's words don't change what
 * it's on.
 */
const goalKey = (goal: SessionGoal | null): string =>
  goal === null
    ? ""
    : "number" in goal
      ? goal.repo + "#" + String(goal.number)
      : "path" in goal
        ? goal.repo + ":" + goal.path
        : '"' +
          goal.text.replace(/\s+/g, " ").trim().slice(0, GOAL_KEY_TEXT) +
          '"';

/** Most of a goal's words its key keeps: what a list of agents says it's on. */
const GOAL_KEY_TEXT = 200;

const NO_SESSION: SessionCompact = {
  state: "none",
  since: null,
  session: null,
};

export type {
  SessionRef as Ref,
  SessionDef as Def,
  SessionVal as Val,
  SessionRow as Row,
  SessionStateRow as StateRow,
  SessionCompactRow as CompactRow,
  SessionState as State,
  SessionGoal as Goal,
  SessionCause as Cause,
  SessionModStart as ModStart,
  SessionGuide as Guide,
  SessionStopped as Stopped,
  SessionView as View,
  SessionCompact as Compact,
  SessionStartBody as StartBody,
  SessionStarted as Started,
  SessionPending as Pending,
  SessionGoalBody as GoalBody,
  SessionModelBody as ModelBody,
  SessionModelLimit as ModelLimit,
  SessionRoleBody as RoleBody,
  SessionLine as Line,
  SessionUndoBody as UndoBody,
  SessionReach as Reach,
  SessionList as List,
  SessionDetail as Detail,
  SessionRenewedBy as RenewedBy,
  SessionUsage,
  SessionDoing as Doing,
  SessionToken as Token,
  SessionEnds as Ends,
  SessionStartOf as StartOf,
  SessionMovedBody as MovedBody,
  SessionWakeCheckBody as WakeCheckBody,
  SessionWakeCheck as WakeCheck,
  SessionCovered as Covered,
  SessionHeardBody as HeardBody,
  SessionListedBody as ListedBody,
  SessionListedStop as ListedStop,
  SessionMachine as Machine,
  SessionMachineListed as MachineListed,
  SessionCodespace as Codespace,
  SessionCodespaceTunnel as CodespaceTunnel,
  SessionJobAgent as JobAgent,
  UsageActivity as Activity,
  UsageTokens as Tokens,
  UsageModelTokens as ModelTokens,
  UsageTurnTokens as TurnTokens,
  UsageDay as Day,
  UsageDays as Days,
  UsageTurn as Turn,
  UsageBody,
  UsageRecorded,
  UsageGoalSpend as GoalSpend,
  UsageGoals as Goals,
  UsageListed as Listed,
  TranscriptCheckBody,
  TranscriptRefusal,
  TranscriptCheck,
  TranscriptAppended,
  TranscriptPage,
  TranscriptWholeState,
};

export type {
  SessionRest as Rest,
  SessionFailed as Failed,
  SessionFailedWhy as FailedWhy,
};
export { MAX_FAILED_DETAIL, failedOf, refusalOf, waitsOnBudget, wordsOf };
export {
  MAX_REST_ON,
  NO_SESSION,
  compactOfRow,
  fromSessionRow as fromRow,
  goalKey,
  goalRepo,
  isCompactState,
  isLive,
  isRecord,
  parseRepos,
  mayBrowse,
  mayHoldToken,
  isSessionState as isState,
  listedRetryMs,
  UNHEARD_TOLD_MS,
  readGoal,
  viewOfSession as viewOf,
  GOALS_TOP,
  HARNESS,
  KEEP_SESSIONS,
  LAST_HOUR_MS,
  LIST_PAGE,
  MAX_LIST_PAGE,
  MAX_MESSAGE,
  MAX_GOAL_TEXT,
  PRUNE_SESSIONS,
  SESSION_TOKEN_MS,
  MAX_GOALS_TOP,
  DAYS,
  MAX_DAYS,
  MAX_MODELS,
  MAX_TURNS,
};
