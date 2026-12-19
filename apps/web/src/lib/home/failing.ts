// A repository's default branch failing its checks, on Home: GitHub's red ✗ on main, for the repositories
// the viewer's work is in (floor-schema's read 3: each repository keeps whether its default branch
// passes, and the readable read Home already makes carries it). Pure: no reads, so tests run it as it is.
//
// Only "failing" is news. Passing says nothing a person needs, and "not known yet" (a repository whose
// Tenant hasn't worked it out) carries none, so neither shows (design-chief).
import type * as ReadsClient from "@githost/repo/reads";

/** A repository as the readable read answers it. */
type Found = Awaited<
  ReturnType<typeof ReadsClient.readable>
>["found"][number]["repo"];

/** One repository whose default branch is failing. */
export interface Failing {
  /** `owner/name`. */
  readonly repo: string;
  /** The default branch's name, where the repository says it. */
  readonly branch: string;
  /** When it turned, ms since the epoch. */
  readonly since: number;
  /** The check that turned it: its name, and its page or the run it's a job of. */
  readonly check: {
    readonly name: string;
    readonly url: string | null;
    readonly run: number | null;
  } | null;
  /** The newest open issue or pull request that names the failure; null when nothing does. */
  readonly on: {
    readonly number: number;
    readonly title: string;
    readonly isPull: boolean;
  } | null;
  /** A newer commit is still being checked, so it may be fixed already. */
  readonly checking: boolean;
}

/** The most failing branches Home names; past them, how many more. */
export const FAILING_SHOWN = 3;

/** Of the repositories read, those whose default branch is failing, the longest failing first. */
export function failingOf(repos: readonly Found[]): Failing[] {
  return repos
    .flatMap((r): Failing[] => {
      const c = r.checks;
      if (c?.state !== "failing" || c.since === null) return [];
      return [
        {
          repo: `${r.ownerLogin}/${r.name}`,
          branch: r.defaultBranch ?? "main",
          since: c.since,
          check: c.check,
          on: c.on,
          checking: c.newer === "checking",
        },
      ];
    })
    .sort((a, b) =>
      a.since !== b.since ? a.since - b.since : a.repo.localeCompare(b.repo),
    );
}

/**
 * What one is, as a sentence without its period, led by the repository so it never opens on a
 * lowercase branch name: "harbor/host's main branch is failing".
 */
export function failingTitle(f: Failing): string {
  return `${f.repo}’s ${f.branch} branch is failing`;
}
