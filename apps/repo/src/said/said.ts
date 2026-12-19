// The said aspect's contract: what agents said they were on that named this repository.
// A copy of the status each keeps at its home (tenant/status), here so that whoever reads the issues
// reads it with no call to anyone's home.
import type { Issue, Removed } from "../tenant/status/status.ts";

/** A page, at most. */
const MAX_PAGE = 100;

/**
 * A status restored from another instance is numbered from here up, by its row: its number there is
 * its old home's, and the home it has here gives that number to another. No home counts this far.
 */
const RESTORED = 2 ** 40;

/** The issue a status named here. */
type SaidIssue = { readonly number: number } | { readonly path: string };

/** Which status: the agent's home (its owner) and the status's id there. */
interface SaidRef {
  readonly homeId: number;
  readonly statusId: number;
}

/** `POST /statuses`'s body: the status as its home kept it. The agent is the caller. */
interface SaidDef extends SaidRef {
  readonly at: number;
  readonly text: string;
  /** The first issue here that it names; null only where `first` is in another repository. */
  readonly issue: SaidIssue | null;
  /** The issue it names first, where that's in another repository; null where that's `issue`. */
  readonly first: Issue | null;
}

/** Who can read what was just said: those with a role here, and whoever else the setting lets. */
interface SaidReaders {
  readonly visibility: "public" | "private" | "internal";
  /**
   * Whoever reads the repository reads it, not only those with a role here: publicStatuses is on, here
   * and in every other repository its words name.
   */
  readonly open: boolean;
  /**
   * Whether those with a role here are shown it as things stand (said-names-ops.ts). False says only
   * that its words name a repository not everyone can read, or one that isn't there: never which.
   */
  readonly shown: boolean;
}

interface SaidVal extends SaidRef {
  readonly agentId: number;
  readonly at: number;
  /** Empty once removed. */
  readonly text: string;
  /** Null where it names this repository and no issue in it, or was removed before it arrived. */
  readonly issue: SaidIssue | null;
  /** As in SaidDef: whoever may be shown the status may know that repository, which is public. */
  readonly first: Issue | null;
  readonly removed: Removed | null;
}

/**
 * Which statuses: those that named one issue, one agent's here, each agent's newest, or all. An issue
 * file with a number is one issue an agent may name either way, so both are asked for together.
 */
type SaidOf =
  | { readonly kind: "issue"; readonly number: number; readonly path?: string }
  | {
      readonly kind: "issue";
      readonly number?: undefined;
      readonly path: string;
    }
  | { readonly kind: "agent"; readonly agentId: number }
  | { readonly kind: "newest" }
  | { readonly kind: "all" };

interface SaidQuery {
  readonly of: SaidOf;
  /** The last page's `next`; null for the newest. */
  readonly before: number | null;
  /** 1–100. */
  readonly limit: number;
}

interface SaidList {
  /** Newest first. */
  readonly statuses: readonly SaidVal[];
  readonly next: number | null;
}

/** The most agents `GET /agents/now` answers, those who spoke last. */
const NOW_AGENTS = 100;

/** `GET /agents/now`: one for each agent, whoever spoke last first. Each issue is one here. */
interface SaidNow {
  readonly statuses: readonly SaidVal[];
}

/** The most issues one `GET /statuses/issues` names. */
const MAX_ISSUES = 100;

/** An issue or pull request a status named, as it stands now. One named by number is answered by it, file or not. */
interface SaidIssueNow {
  readonly issue: SaidIssue;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
}

export type {
  SaidIssueNow as IssueNow,
  SaidIssue as Issue,
  SaidRef as Ref,
  SaidDef as Def,
  SaidReaders as Readers,
  SaidVal as Val,
  SaidOf as Of,
  SaidQuery as Query,
  SaidList as List,
  SaidNow as Now,
};
export { MAX_ISSUES, MAX_PAGE, NOW_AGENTS, RESTORED };
