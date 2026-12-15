// The refs aspect's types: a repository's refs, the commands a push, merge or commit runs against
// them, and their results. The compare-and-swap runs inside the caller's transactionSync, with the
// pack row (plat-pack's receive) or the merge's commit, so refs never point at objects not listed.
import type * as Repo from "../repo/repo.ts";

/** The all-zero id: a ref that doesn't exist (as `old`, a create; as `new`, a delete). */
const ZERO_OID = "0".repeat(40);

interface RefVal {
  readonly name: string;
  readonly oid: Repo.Oid;
  /** An annotated tag's target, or null. */
  readonly peeled: Repo.Oid | null;
}

/** One ref's move: from `old` (what the caller saw) to `new`. */
interface RefCommand {
  readonly name: string;
  readonly old: Repo.Oid;
  readonly new: Repo.Oid;
  readonly peeled?: Repo.Oid | null | undefined;
  /**
   * Whether the update rewrites history (the engine's force-push check, protect.rs): undefined
   * counts as forced, so a rule that keeps tips fails closed on an unchecked update.
   */
  readonly forced?: boolean | undefined;
  /** This update's reason when it isn't the write's (a push's bypass of a pull request requirement). */
  readonly reason?: Repo.RefReason | undefined;
}

/** A command's outcome, in git's report-status terms. */
type RefResult =
  | { readonly name: string; readonly ok: true }
  | { readonly name: string; readonly ok: false; readonly reason: string };

/** `GET /refs`: refs under `prefix` (`refs/heads/`, `refs/tags/`, or "" for all), by name. */
interface RefListQuery {
  readonly prefix: string;
  /** The last name of the previous page, or "". */
  readonly after: string;
  readonly limit: number;
}

/** `GET /refs/counts`: the repository home's branch and tag counts. */
interface RefCounts {
  readonly branches: number;
  readonly tags: number;
}

/** Who moves the refs and why: recorded on each command's ref_log row. */
interface RefWrite {
  readonly by: Repo.Actor | null;
  readonly kind: "user" | "agent";
  readonly reason: Repo.RefReason;
  /** The session its writer gave: a push's option, or the seal's. A claim, where the act's isn't. */
  readonly session: string | null;
  readonly chain: readonly Repo.AccountId[];
}

/**
 * GET /log's page. `after`: oldest first from there (acceptance's complete record); otherwise
 * newest first, before `before` (the API's and web's history).
 */
type RefLogQuery =
  | { readonly after: number; readonly limit: number }
  | { readonly before: number | null; readonly limit: number };

/** GET /log's limit: the gateway's (1 to 1,000, 50 by default). */
const LOG_LIMIT_DEFAULT = 50;
const LOG_LIMIT_MAX = 1000;

export type {
  RefVal as Val,
  RefCommand as Command,
  RefResult as Result,
  RefLogQuery as LogQuery,
  RefWrite as Write,
  RefListQuery as ListQuery,
  RefCounts as Counts,
};
export { ZERO_OID, LOG_LIMIT_DEFAULT, LOG_LIMIT_MAX };
