// The status aspect's contract: an agent says, in a sentence of its own, what it's on, and where the
// work rests on something it hasn't checked, says so in the same words. A status is just text: the
// issue it's indexed by is the first one its words name, as a comment names one (namedIn), found by
// the front as the agent reads it. Every one is kept, at the agent's home.

import type * as Ingest from "../ingest/ingest.ts";

/** The most characters a status may be: a few sentences, and the longest an older caller sends (wordsOf). */
const MAX_TEXT = 3000;
/** The most other repositories one is copied to. */
const MAX_COPIES = 4;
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

/** What an agent says: its words, and the issue they name first (null for none it can read). */
interface StatusDef {
  readonly text: string;
  readonly issue: StatusIssue | null;
}

/** `POST /statuses`'s body: what's said, and which other repositories are to have a copy. */
interface StatusSaying extends StatusDef {
  /** The repositories its words name besides its issue's, by id (said/said-about.ts): at most MAX_COPIES. */
  readonly copies: readonly number[];
}

/** Who removed a status, and when. */
interface StatusRemoved {
  readonly by: number;
  readonly at: number;
}

/** A removal judged by a repository that has a copy. */
interface StatusRemovedFrom extends StatusRemoved {
  readonly repoId: number;
}

/** A status as kept. Its words never change; removed, they're gone and the rest stays. */
interface StatusVal extends StatusDef {
  /** Unique at this Tenant, so a status is named by its agent (whose owner says which) and its id. */
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  /** The session it spoke in, when its credential was that session's own; else null. */
  readonly session: string | null;
  /** Set once it's removed: `text` is then empty. */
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
  /** Who stopped or retired it, by account id: an ended moment's, when someone did; null otherwise. */
  readonly by: number | null;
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

/** An issue in a status's words: `repo` null for a `#12` alone. */
type StatusMention =
  | { readonly repo: string | null; readonly number: number }
  | { readonly repo: string; readonly path: string };

/**
 * The issues and pull requests a status's words name, in order, as a comment names one: `owner/name#12`,
 * or `#12` alone (`repo` null), which is the agent's goal's repository's; or an issue file, as
 * `owner/name:issues/x.md`, the way githost names one elsewhere (a goal, an issue's page), since a
 * board's cards are issue files. Not inside a word, a path, a URL or an HTML entity, as
 * issues/issues-xref.ts reads a comment.
 */
function mentionsIn(text: string): readonly StatusMention[] {
  const all = text.matchAll(
    /(?<![\w./#&@:-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?::((?:[\w.-]+\/){0,20}[\w.-]{1,200}\.md)(?![\w/-])|#([1-9]\d{0,9})(?![\w#]))|#([1-9]\d{0,9})(?![\w#]))/g,
  );
  return [...all].map(([, repo, path, number, alone]) => {
    if (repo !== undefined && path !== undefined) return { repo, path };
    if (repo !== undefined && number !== undefined)
      return { repo, number: Number(number) };
    return { repo: null, number: Number(alone) };
  });
}

/** The first of them, which indexes the status; undefined for none. */
const namedIn = (text: string): StatusMention | undefined =>
  mentionsIn(text)[0];

/** The fields a status had before it was just text, as a caller that began before then may send them. */
const OLDER_FIELDS = ["issue", "assuming", "answers"] as const;

/**
 * A status's words with what an older caller sent beside them said in them, so its call works and
 * nothing it said is lost: the issue in parentheses, unless the words name it, then each thing it
 * was assuming as a sentence, as the migration said the kept ones (migrations/status/0006).
 * `answers` named beliefs by number, for an ask that's gone, so it's dropped.
 */
function wordsOf(
  text: string,
  older: { readonly issue?: unknown; readonly assuming?: unknown },
): string {
  const { issue, assuming } = older;
  let words = text.trim();
  if (
    words !== "" &&
    typeof issue === "string" &&
    issue.trim() !== "" &&
    !words.includes(issue.trim())
  ) {
    const end = /[.!?]+$/.exec(words)?.[0] ?? "";
    words =
      words.slice(0, words.length - end.length) + ` (${issue.trim()})` + end;
  }
  const items: readonly unknown[] = Array.isArray(assuming) ? assuming : [];
  const beliefs = items
    .flatMap((b) =>
      typeof b === "string" && b.trim() !== "" ? [b.trim()] : [],
    )
    .map((b) => (/[.!?]$/.test(b) ? b : b + "."));
  if (words === "" || beliefs.length === 0) return words;
  return words + (/[.!?]$/.test(words) ? "" : ".") + " " + beliefs.join(" ");
}

/**
 * `GET /statuses/newest` looks through an agent's newest NEWEST_LOOKED statuses for the repositories
 * they named, and gives the first NEWEST_REPOS of them, each with the newest status that named it: a
 * front asks each, as its caller, for that status there.
 */
const NEWEST_LOOKED = 10;
const NEWEST_REPOS = 4;

/** A repository a status named, and the newest status that named it. */
interface StatusNamedIn {
  readonly repoId: number;
  readonly statusId: number;
}

/**
 * `GET /statuses/newest`, to a front only: for a caller who reads the agent's statuses, its newest
 * (null where it said nothing or removed it); for anyone else, the repositories its newest statuses
 * named, newest first, each with the status that last named it, ids only, never words, for the front
 * to ask as the caller.
 */
type StatusNewest =
  | { readonly reads: true; readonly status: StatusVal | null }
  | { readonly reads: false; readonly named: readonly StatusNamedIn[] };

/** An issue as it's written: `owner/name#12`, or an issue file's `owner/name:issues/x.md`. */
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
  StatusSaying as Saying,
  StatusMention as Mention,
  StatusRemoved as Removed,
  StatusRemovedFrom as RemovedFrom,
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
  StatusNewest as Newest,
  StatusNamedIn as NamedIn,
};
export {
  MAX_AROUND,
  MAX_COPIES,
  MAX_COUNTED,
  MAX_PAGE,
  MAX_SINCE,
  MAX_TEXT,
  NEWEST_LOOKED,
  NEWEST_REPOS,
  formatIssue,
  mentionsIn,
  namedIn,
  OLDER_FIELDS,
  wordsOf,
};
