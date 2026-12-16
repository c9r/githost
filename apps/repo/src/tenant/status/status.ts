// The status aspect's contract: an agent says, in a sentence, what it's on, with the issue it's for
// and what it's taking for granted when it has them. Every one is kept, at the agent's home.

import type * as Ingest from "../ingest/ingest.ts";
import type * as Guesses from "./guesses.ts";

/** The most characters a status's sentence may be. */
const MAX_TEXT = 500;
/** The most beliefs one status lists, and the most characters of each. */
const MAX_ASSUMING = 5;
const MAX_BELIEF = 300;
/** The most one page answers. */
const MAX_PAGE = 100;
/** The most agents each group of `GET /statuses/around` answers, and the most it counts. */
const MAX_AROUND = 40;
const MAX_COUNTED = 1000;

/** An issue as an agent writes it: by its number, or an issue file by its path. */
type StatusNamed =
  | { readonly repo: string; readonly number: number }
  | { readonly repo: string; readonly path: string };

/**
 * The issue a status is for, its repository found by the front, which checked that the agent reads
 * it. `repo` is the name as the agent wrote it then; `repoId` stays right through a rename. Whether
 * the issue itself exists isn't checked.
 */
type StatusIssue = StatusNamed & { readonly repoId: number };

/** What an agent says. Only `text` is ever needed: the rest is null or empty when it has none. */
interface StatusDef {
  readonly text: string;
  readonly issue: StatusIssue | null;
  /** One belief each, as the agent put it; answered by its position here. */
  readonly assuming: readonly string[];
}

/**
 * How a belief the agent stopped saying turned out, in its own words: it found it so, found it
 * wrong, or the work moved where it no longer matters.
 */
type StatusSettledAs = "confirmed" | "wrong" | "moot";
const SETTLED_AS: readonly StatusSettledAs[] = ["confirmed", "wrong", "moot"];
/** The most characters of how the agent knows. */
const MAX_HOW = 300;

/** The agent's own word on one of its beliefs it no longer says. */
interface StatusSettled {
  /** Its place among the status's `assuming`, from 1. */
  readonly n: number;
  readonly as: StatusSettledAs;
  /** How it knows, in a sentence; null when it didn't say. */
  readonly how: string | null;
  readonly at: number;
}

/** What the agent settles: one belief of one of its statuses. */
interface StatusSettle {
  readonly status: number;
  readonly n: number;
  readonly as: StatusSettledAs;
  readonly how: string | null;
}

/**
 * A belief the agent's last status on the same issue said and the new one doesn't, neither answered
 * nor settled: the agent is asked, once, how it turned out.
 */
interface StatusDropped {
  readonly status: number;
  readonly n: number;
  readonly belief: string;
}

/** A status just said, with the beliefs it dropped. */
interface StatusSaid extends StatusVal {
  readonly dropped: readonly StatusDropped[];
}

/** Who removed a status, and when. */
interface StatusRemoved {
  readonly by: number;
  readonly at: number;
}

/** A removal judged by the repository whose issue the status named. */
interface StatusRemovedFrom extends StatusRemoved {
  readonly repoId: number;
}

/**
 * A guess of this status that someone answered, and which repository holds the answer. Never its
 * words, nor the file's path, which can hold some: those are for whoever reads that repository, and
 * the Tenant can't judge that its reader does. The repository says them (answers' `about`).
 */
interface StatusAnswered extends Guesses.Mark {
  /** The repository holding the answer. */
  readonly repoId: number;
  /**
   * Whoever answered, when that's the repository the status named and githost knows. A front shows it
   * only to someone who reads the repository.
   */
  readonly byId: number | null;
}

/**
 * What a repository says about a guess: the answer it holds, or null when it holds none any more.
 * `n` is the guess's place in the status, from 1.
 */
interface StatusAnsweredFrom {
  readonly repoId: number;
  readonly agentId: number;
  readonly n: number;
  readonly answer: {
    readonly at: number;
    /** Whoever pushed it here, as githost saw; null when that isn't known. */
    readonly byId: number | null;
  } | null;
}

/**
 * A status as kept. Its words never change; removed, they're gone and the rest stays. `answered`
 * grows as its guesses are answered.
 */
interface StatusVal extends StatusDef {
  readonly answered: readonly StatusAnswered[];
  /** The agent's own word on beliefs it stopped saying, one for each it settled, by place. */
  readonly settled: readonly StatusSettled[];
  /** Unique at this Tenant, so a status is named by its agent (whose owner says which) and its id. */
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  /** The session it spoke in, when its credential was that session's own; else null. */
  readonly session: string | null;
  /** Set once it's removed: `text` and `assuming` are then empty. */
  readonly removed: StatusRemoved | null;
  /**
   * Where the session it was said in stands now: its newest moment, as its Account delivered it.
   * Null with no session, or none heard of yet (a status said before githost kept them).
   */
  readonly sessionNow: StatusSessionNow | null;
  /**
   * The agent's newest session moment, whichever session: when it's another session than this
   * status's, the agent was woken or started again and hasn't said anything since. Null when none is
   * known.
   */
  readonly agentNow: StatusAgentNow | null;
}

/** An agent's newest session moment, with the session it's of. */
interface StatusAgentNow extends StatusSessionNow {
  readonly session: string;
}

/** A session's newest moment: live (started, resumed), waiting until a time, failed or ended. */
interface StatusSessionNow {
  readonly moment: Ingest.SessionMoment;
  readonly why: Ingest.SessionWhy | null;
  /** When it carries on by itself: a waiting session's. */
  readonly until: number | null;
  /** The runner's or Claude Code's own words, as a failure's or a lost runner's; null for none. */
  readonly detail: string | null;
  readonly at: number;
}

/** Whose statuses: one agent's, those of the agents one account made, or every agent's here. */
type StatusOf =
  | { readonly kind: "agent"; readonly accountId: number }
  | { readonly kind: "creator"; readonly accountId: number }
  | { readonly kind: "all" };

interface StatusListQuery {
  readonly of: StatusOf;
  /** Older than this status (the last page's `next`); null for the newest. */
  readonly before: number | null;
  /** 1–100. */
  readonly limit: number;
}

interface StatusList {
  /** Newest first. */
  readonly statuses: readonly StatusVal[];
  /** The next page's `before`; null at the end. */
  readonly next: number | null;
}

interface StatusLatestQuery {
  /** The agents this account made; null for every agent here. */
  readonly creatorId: number | null;
  /**
   * Also say when each agent last acted in this repository. The front has judged that its viewer
   * reads the repository: the Tenant doesn't.
   */
  readonly repoId: number | null;
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
}

/** An agent and the newest thing it said; null when it has never said anything. */
interface StatusLatest {
  readonly agentId: number;
  readonly status: StatusVal | null;
  /**
   * Its last status before that on the same issue that was assuming something, when `status` says no
   * assumptions: a status that leaves a guess out doesn't say anyone checked it. Null otherwise, and once each of
   * its guesses had been answered before `status`: the agent has moved on.
   */
  readonly earlier: StatusVal | null;
  /**
   * When it last acted in the repository asked about, in the 90 days its activity is kept; null when
   * it hasn't, or when none was asked about.
   */
  readonly actedAt: number | null;
}

interface StatusLatestPage {
  /**
   * Whoever spoke last first, then those that never have. An agent that speaks while the pages are
   * being read moves to the front, so a later page may not hold it.
   */
  readonly agents: readonly StatusLatest[];
  readonly next: string | null;
}

/** Agents one account made: those who spoke last, and how many there are. */
interface StatusGroup {
  /** Whoever spoke last first, then those that never have; at most MAX_AROUND. */
  readonly agents: readonly {
    readonly agentId: number;
    /** The newest thing it said; null for none, or one removed. */
    readonly status: StatusVal | null;
  }[];
  /** How many there are; at least this many when `capped` (MAX_COUNTED). */
  readonly total: number;
  readonly capped: boolean;
}

/**
 * An agent and those around it. Whether the agent reads the repository each status names isn't
 * judged: the front does, and leaves out those it doesn't.
 */
interface StatusAround {
  /** As in StatusBeside. */
  readonly readsIssues: boolean;
  readonly own: StatusVal | null;
  /** As in StatusLatest, for `own`. */
  readonly earlier: StatusVal | null;
  /** Who made it; its status when it's an agent homed here. */
  readonly maker: {
    readonly accountId: number;
    readonly status: StatusVal | null;
  } | null;
  /** The others its maker made. */
  readonly beside: StatusGroup;
  /** The ones it made. */
  readonly made: StatusGroup;
}

/** A page of what the agents beside one said, unjudged as StatusAround is. */
interface StatusBeside extends StatusList {
  /**
   * The agent's grant and token read issues. Without it, what was said about an issue is for the
   * agent only where the repository is public.
   */
  readonly readsIssues: boolean;
}

/** The most of what an agent did since its last status that `GET /statuses/since` lists. */
const MAX_SINCE = 20;

/** One thing an agent did, wherever it acted, as its home kept it (views' actor feed). */
interface StatusSinceEvent {
  readonly at: number;
  readonly repoId: number;
  /** The feed's kind: refs.pushed, issues.opened, pulls.merged, issues.comment_created… */
  readonly kind: string;
  /** What it's about: an issue's or a pull request's number, a ref's name; null when unknown. */
  readonly subject: { readonly kind: string; readonly id: string } | null;
  /** An issue's or a pull request's title at the time; null for anything else. */
  readonly title: string | null;
  /** A push's new tip; null for anything else, and for a deleted ref. */
  readonly head: string | null;
}

/**
 * What the agent acting last said it was on, and what it did since (newest first, at most
 * MAX_SINCE, `more` past it): for githost's plugin, to ask whether that's still so.
 */
interface StatusSince {
  readonly own: StatusVal | null;
  readonly acted: readonly StatusSinceEvent[];
  readonly more: boolean;
  /** What's kept starts here (ms): with no status, what it did since then. */
  readonly retainedSince: number;
}

const ISSUE = /^([^/\s#:]+\/[^/\s#:]+)(?:#([1-9]\d{0,9})|:(\S.{0,499}))$/;

/** How an issue is written: what parseIssue reads, for a refusal to quote. */
const ISSUE_FORM = "owner/name#12, or owner/name:issues/x.md for an issue file";

/** An issue as an agent writes it (ISSUE_FORM), or undefined when it isn't one. */
function parseIssue(text: string): StatusNamed | undefined {
  const m = ISSUE.exec(text.trim());
  const repo = m?.[1];
  if (repo === undefined) return undefined;
  const number = m?.[2];
  if (number !== undefined) return { repo, number: Number(number) };
  const path = m?.[3];
  return path === undefined ? undefined : { repo, path };
}

/** An issue as it's written. */
function formatIssue(issue: StatusNamed): string {
  return "number" in issue
    ? issue.repo + "#" + String(issue.number)
    : issue.repo + ":" + issue.path;
}

export type {
  StatusSessionNow as SessionNow,
  StatusAgentNow as AgentNow,
  StatusNamed as Named,
  StatusIssue as Issue,
  StatusDef as Def,
  StatusRemoved as Removed,
  StatusSettledAs as SettledAs,
  StatusSettled as Settled,
  StatusSettle as Settle,
  StatusDropped as Dropped,
  StatusSaid as Said,
  StatusRemovedFrom as RemovedFrom,
  StatusAnswered as Answered,
  StatusAnsweredFrom as AnsweredFrom,
  StatusVal as Val,
  StatusOf as Of,
  StatusListQuery as ListQuery,
  StatusList as List,
  StatusLatestQuery as LatestQuery,
  StatusLatest as Latest,
  StatusLatestPage as LatestPage,
  StatusGroup as Group,
  StatusAround as Around,
  StatusBeside as Beside,
  StatusSinceEvent as SinceEvent,
  StatusSince as Since,
};
export {
  ISSUE_FORM,
  MAX_AROUND,
  MAX_COUNTED,
  MAX_ASSUMING,
  MAX_BELIEF,
  MAX_HOW,
  MAX_PAGE,
  MAX_SINCE,
  MAX_TEXT,
  SETTLED_AS,
  formatIssue,
  parseIssue,
};
