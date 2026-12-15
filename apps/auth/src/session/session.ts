// The session, usage and transcript aspects' wire types: an agent's work sessions on its owner's
// runners, what they used, and what they said. A session's job queue is its runner's RunnerQueue,
// in repo; its record is here, at the agent.

import type * as Budget from "../budget/budget.ts";
import type * as Inbound from "@githost/lib/inbound";

/** Sessions an agent keeps (newest). */
const KEEP_SESSIONS = 200;
/** Most turns one usage report carries: the plugin's backlog after failed posts. */
const MAX_TURNS = 20;
/** Most models one usage report names, across its turns. */
const MAX_MODELS = 8;
/** The goals GET /usage/goals lists when none is asked, and the most it lists. */
const GOALS_TOP = 10;
const MAX_GOALS_TOP = 50;

type SessionState = Inbound.SessionState;

/** A goal: an issue (a number in a repository) or an issue file (a path in one). */
type SessionGoal =
  | { readonly repo: string; readonly number: number }
  | { readonly repo: string; readonly path: string };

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
  readonly goalSetAt: number;
  readonly goalSetBy: number;
  readonly goalVersion: number;
  readonly endedBy: number | null;
  readonly kept: readonly Inbound.KeptWork[] | null;
  readonly guide: SessionGuide | null;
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
  /** End a live session and start a new one in its folder. */
  readonly fresh: boolean;
  /** Resume the last stopped session's conversation, if it can. */
  readonly resume: boolean;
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

/** POST /session/undo. */
interface SessionUndoBody {
  readonly session: string;
  readonly why: string;
}

/** GET /session/list?before=&limit=. */
interface SessionList {
  readonly sessions: readonly SessionView[];
  readonly next: number | null;
}

/** GET /session/token's answer, to the session's runner. */
type SessionToken =
  | { readonly token: string; readonly expiresAt: number }
  | { readonly refused: "no-session" | "ended" };

/** POST /session/moved: the queue message, as the consumer passes it on. */
type SessionMovedBody = Inbound.SessionMovedMessage;

/** POST /session/wake-check. */
interface SessionWakeCheckBody {
  readonly authors: readonly number[];
  readonly at: number;
}

/** POST /session/wake-check's answer. */
type SessionWakeCheck =
  | {
      readonly wake: true;
      readonly runner: string;
      readonly session: string;
      /** The author whose standing the consumer still has to ask (at its own object); null: none. */
      readonly ask: number | null;
    }
  | {
      readonly wake: false;
      readonly why: "no-session" | "not-trusted" | "budget" | "asleep";
    };

/** POST /session/heard. */
interface SessionHeardBody {
  readonly at: number;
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

/** One turn as the plugin reports it. */
interface UsageTurn {
  /** The plugin's id for the turn: a retry reuses it. */
  readonly turn: string;
  readonly state: UsageActivity;
  readonly at: number;
  readonly usage: readonly UsageModelTokens[];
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

type TranscriptRefusal = "closed" | "too-big" | "no-session";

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

export type {
  SessionState as State,
  SessionGoal as Goal,
  SessionGuide as Guide,
  SessionView as View,
  SessionCompact as Compact,
  SessionStartBody as StartBody,
  SessionGoalBody as GoalBody,
  SessionRoleBody as RoleBody,
  SessionUndoBody as UndoBody,
  SessionList as List,
  SessionToken as Token,
  SessionMovedBody as MovedBody,
  SessionWakeCheckBody as WakeCheckBody,
  SessionWakeCheck as WakeCheck,
  SessionHeardBody as HeardBody,
  UsageActivity as Activity,
  UsageTokens as Tokens,
  UsageModelTokens as ModelTokens,
  UsageTurn as Turn,
  UsageBody,
  UsageRecorded,
  UsageListed as Listed,
  TranscriptCheckBody,
  TranscriptRefusal,
  TranscriptCheck,
  TranscriptAppended,
  TranscriptPage,
};
export {
  GOALS_TOP,
  KEEP_SESSIONS,
  MAX_GOALS_TOP,
  MAX_MODELS,
  MAX_TURNS,
};
