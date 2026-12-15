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
}

/** A command's outcome, in git's report-status terms. */
type RefResult =
  | { readonly name: string; readonly ok: true }
  | { readonly name: string; readonly ok: false; readonly reason: string };

/** GET /log's page: every update, in order, with its agent. */
interface RefLogQuery extends Repo.PageParams {
  readonly after?: number | undefined;
}

export type {
  RefVal as Val,
  RefCommand as Command,
  RefResult as Result,
  RefLogQuery as LogQuery,
};
export { ZERO_OID };
