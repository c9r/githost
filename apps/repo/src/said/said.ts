// The said aspect's contract: what agents said they were on that named an issue in this repository.
// A copy of the status each keeps at its home (tenant/status), here so that whoever reads the issues
// reads it with no call to anyone's home.
import type * as Guesses from "../tenant/status/guesses.ts";
import type { Removed } from "../tenant/status/status.ts";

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
  readonly issue: SaidIssue;
  readonly assuming: readonly string[];
}

/** Who can read what was just said: whoever reads the repository, which is anyone when it's public. */
interface SaidReaders {
  readonly visibility: "public" | "private" | "internal";
}

/**
 * A guess someone answered. `path` is the decision file here, and null when another repository holds
 * the answer: whoever reads this one may not read that, so where it is and whose aren't said.
 */
interface SaidAnswered extends Guesses.Mark {
  readonly path: string | null;
  readonly byId: number | null;
}

/** `PUT /statuses/:homeId/:statusId/answered`: another repository answered a guess, or no longer does. */
interface SaidAnsweredFrom {
  readonly agentId: number;
  readonly n: number;
  readonly at: number | null;
}

interface SaidVal extends SaidRef {
  readonly agentId: number;
  readonly at: number;
  /** Empty once removed, as `assuming` is. */
  readonly text: string;
  /** Null only where it was removed before the repository had it. */
  readonly issue: SaidIssue | null;
  readonly assuming: readonly string[];
  readonly answered: readonly SaidAnswered[];
  readonly removed: Removed | null;
  /**
   * In `newest` only: the agent's last status before this on the same issue that was assuming
   * something, when this one says no assumptions; null when there's none, and once each of its guesses had been
   * answered before this one: the agent has moved on.
   */
  readonly earlier?: SaidVal | null;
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

/** The most issues one `GET /statuses/issues` names. */
const MAX_ISSUES = 50;

/** An issue a status named, as it stands now. One named by number is answered by it, file or not. */
interface SaidIssueNow {
  readonly issue: SaidIssue;
  readonly title: string;
  readonly open: boolean;
}

export type {
  SaidIssueNow as IssueNow,
  SaidIssue as Issue,
  SaidRef as Ref,
  SaidDef as Def,
  SaidReaders as Readers,
  SaidAnswered as Answered,
  SaidAnsweredFrom as AnsweredFrom,
  SaidVal as Val,
  SaidOf as Of,
  SaidQuery as Query,
  SaidList as List,
};
export { MAX_ISSUES, MAX_PAGE, RESTORED };
