// The status aspect's contract: an agent says, in a sentence of its own, what it's on, and where the
// work rests on something it hasn't checked, says so in the same words. A status is just text: the
// issue it's indexed by is the first one its words name, as a comment names one (namedIn), found by
// the front as the agent reads it. Every one is kept, at the agent's home.

import type * as Ingest from "../ingest/ingest.ts";

/** The most characters a status may be: room for a few sentences. */
const MAX_TEXT = 2000;
/** The most characters a user status's emoji may be: a `:shortcode:`, or a few emoji. */
const MAX_EMOJI = 100;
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

/**
 * Who reads a status that names no issue, past whoever answers for its account (GitHub's user status
 * scope): the people and agents of whoever owns the account (`home`, the `status` tool's); anyone
 * (`public`); or an organization's members and agents (`org`). One that names an issue is read by
 * whoever reads that issue's repository, whatever its scope.
 */
type StatusScope =
  | { readonly kind: "home" }
  | { readonly kind: "public" }
  | { readonly kind: "org"; readonly orgId: number };

/**
 * Whether a caller sees a status: yes, no, or not judged here, for the front to judge with one call:
 * whether it reads an issue in another owner's repository (its copy there, said/), or is inside
 * another organization.
 */
type StatusSeen =
  | boolean
  | { readonly kind: "repo"; readonly repoId: number }
  | { readonly kind: "org"; readonly orgId: number };

/** Who removed a status, and when. */
interface StatusRemoved {
  readonly by: number;
  readonly at: number;
}

/** A removal judged by the repository whose issue the status named. */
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
  readonly scope: StatusScope;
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

/**
 * What GitHub's changeUserStatus sets: the words, as any status's, with GitHub's emoji, expiry and
 * "busy" (indicatesLimitedAvailability). Words or an emoji: with neither, it's a clear.
 */
interface StatusUserDef extends StatusDef {
  /**
   * GitHub's organizationId, as an account id: null for the default, public for a person or an
   * organization's agent and `home` for a person's agent (GitHub has no agents to follow). The
   * account's own owner is `home`.
   */
  readonly orgId: number | null;
  readonly emoji: string | null;
  /** When it stops being the account's user status (ms); null for never. */
  readonly expiresAt: number | null;
  readonly limited: boolean;
}

/** A status as its account's GitHub user status: the status, and what GitHub adds to it. */
interface StatusUserVal {
  readonly status: StatusVal;
  readonly emoji: string | null;
  readonly expiresAt: number | null;
  readonly limited: boolean;
}

/**
 * `GET /user-status`: an account's user status now, or null (none said, cleared, removed or expired,
 * or one the caller doesn't see). `judge` is what the Tenant couldn't judge (StatusSeen), for the
 * front to before it shows it; null when it's seen.
 */
interface StatusUserNow {
  readonly now: StatusUserVal | null;
  readonly judge: Exclude<StatusSeen, boolean> | null;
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

/**
 * The first issue or pull request a status's words name, as a comment names one: `owner/name#12`,
 * or `#12` alone (`repo` null), which is the agent's goal's repository's; or an issue file, as
 * `owner/name:issues/x.md`, the way githost names one elsewhere (a goal, an issue's page), since a
 * board's cards are issue files. Not inside a word, a path, a URL or an HTML entity, as
 * issues/issues-xref.ts reads a comment. Undefined for none.
 */
function namedIn(
  text: string,
):
  | { readonly repo: string | null; readonly number: number }
  | { readonly repo: string; readonly path: string }
  | undefined {
  const m =
    /(?<![\w./#&@:-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?::((?:[\w.-]+\/){0,20}[\w.-]{1,200}\.md)(?![\w/-])|#([1-9]\d{0,9})(?![\w#]))|#([1-9]\d{0,9})(?![\w#]))/.exec(
      text,
    );
  if (m === null) return undefined;
  const [, repo, path, number, alone] = m;
  if (repo !== undefined && path !== undefined) return { repo, path };
  if (repo !== undefined && number !== undefined)
    return { repo, number: Number(number) };
  return { repo: null, number: Number(alone) };
}

/**
 * A status's words with an `assuming` list said in them, as sentences after the text, the way the
 * migration said the kept ones (migrations/status/0006). For a client written before statuses were
 * prose, which may still send one: what it says isn't lost.
 */
function withAssuming(text: string, assuming: unknown): string {
  if (!Array.isArray(assuming)) return text;
  const items: readonly unknown[] = assuming;
  const said = items
    .flatMap((b) =>
      typeof b === "string" && b.trim() !== "" ? [b.trim()] : [],
    )
    .map((b) => (/[.!?]$/.test(b) ? b : b + "."));
  if (said.length === 0) return text;
  return (
    text + (/[.!?]$/.test(text) ? "" : ".") + " Assuming: " + said.join(" ")
  );
}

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
  StatusScope as Scope,
  StatusSeen as Seen,
  StatusUserDef as UserDef,
  StatusUserVal as UserVal,
  StatusUserNow as UserNow,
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
};
export {
  MAX_AROUND,
  MAX_COUNTED,
  MAX_EMOJI,
  MAX_PAGE,
  MAX_SINCE,
  MAX_TEXT,
  formatIssue,
  namedIn,
  withAssuming,
};
