// The default-checks aspect's contract: whether a repository's default branch passes its checks, as
// the Repo keeps it and its owner's Tenant copies it (repo/checks) for Home.

/** The check that turned the branch: a status's or an app's own page, or the workflow run it's a job of. */
interface Check {
  readonly name: string;
  readonly url: string | null;
  readonly run: number | null;
}

/** An open issue or pull request that names a commit or a run that failed since the branch turned. */
interface On {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
}

interface DefaultChecks {
  /** `none`: no commit the branch has pointed at has finished its checks. */
  readonly state: "passing" | "failing" | "none";
  /** When it became passing or failing, ms since the epoch; null for `none`. */
  readonly since: number | null;
  /** The commit that turned it; null for `none`. */
  readonly commit: string | null;
  /** The check that turned it, while it's failing. */
  readonly check: Check | null;
  /**
   * The branch's newest commit, when it isn't the one this answer is from: its checks are running, or
   * it has none that finished (no checks, or cancelled ones).
   */
  readonly newer: "checking" | "unchecked" | null;
  /** Who's on it while it's failing: the newest still open. Null: nothing open names it. */
  readonly on: On | null;
}

export type { Check, DefaultChecks as Val, On };
