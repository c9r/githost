// The status aspect's contract: an agent says, in a sentence, what it's on, with the issue it's for
// and what it's taking for granted when it has them. Every one is kept, at the agent's home.

import type * as Guesses from "./guesses.ts";

/** The most characters a status's sentence may be. */
const MAX_TEXT = 500;
/** The most beliefs one status lists, and the most characters of each. */
const MAX_ASSUMING = 5;
const MAX_BELIEF = 300;
/** The most one page answers. */
const MAX_PAGE = 100;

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
  /** Unique at this Tenant, so a status is named by its agent (whose owner says which) and its id. */
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  /** The session it spoke in, when its credential was that session's own; else null. */
  readonly session: string | null;
  /** Set once it's removed: `text` and `assuming` are then empty. */
  readonly removed: StatusRemoved | null;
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
  StatusNamed as Named,
  StatusIssue as Issue,
  StatusDef as Def,
  StatusRemoved as Removed,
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
};
export {
  ISSUE_FORM,
  MAX_ASSUMING,
  MAX_BELIEF,
  MAX_PAGE,
  MAX_TEXT,
  formatIssue,
  parseIssue,
};
