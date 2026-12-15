// The gaps: what a ported page reads that no target client answers yet, so the page renders it as
// absent. Each entry says what's missing, what the page shows meanwhile, and whose read closes it.
// Beside PENDING_PAGES (pending-pages.ts), this list may only shrink, and both are empty before
// the switch (platform-lead, 2026-12-14). test/gaps.test.ts holds it to the source: every gap
// named here is used through gap(), every gap() names one here, and none is added past the
// ceiling the test keeps.
//
// A page whose gaps are all closed goes to design-head for review.

export const GAPS = {
  "repo-inside": {
    missing:
      "whether the viewer holds a role in the repository or reads it only because it's public",
    meanwhile:
      "the header shows a role to anyone repo answers a permission for, a public repository's readers included",
    closes: "plat-actors (Repo.View: a direct-grant flag beside permission)",
  },
  "repo-record": {
    missing: "whether the default branch has .githost/config (the Record tab)",
    meanwhile: "no Record tab",
    closes: "plat-actors (Repo.View: record)",
  },
  "plan-warnings": {
    missing: "the owner's plan warnings, for the repository's administrators",
    meanwhile: "no over-plan line in the header",
    closes: "plat-actors (plans on Repo.View for admins)",
  },
  "commit-checks": {
    missing: "each commit's checks, rolled up",
    meanwhile: "no check marks beside commits",
    closes: "plat-actors (CI's commit states)",
  },
  watches: {
    missing: "the viewer's watches in one repository",
    meanwhile:
      "Watch shows as not watching even where the viewer already watches",
    closes: "plat-git (watches filtered by repository)",
  },
  "tag-releases": {
    missing: "the releases of a page of tags",
    meanwhile: "no release labels on Tags",
    closes: "plat-actors (releases by tag)",
  },
  "pull-revision": {
    missing:
      "how many times a pull request's head was pushed (the gateway's revision)",
    meanwhile: 'no "revision N" on a pull request row',
    closes: "collab-port (a head-push count on Pulls.Stored)",
  },
  "pull-queue": {
    missing:
      "each listed pull request's merge-queue entry (Pulls.Stored in a list has none)",
    meanwhile:
      'no "View the <branch> queue" button on Pull requests, and no queue place in a row',
    closes: "collab-port (the queue entry on GET /pulls items)",
  },
  "recent-pushes": {
    missing:
      "the repository's newest ref updates: GET /log serves them newest first, but refs-client has only logAfter",
    meanwhile: 'no "Compare & pull request" for the viewer\'s recent pushes',
    closes:
      "plat-actors (refs-client: a newest-first log read, GET /log?before=&limit=)",
  },
  "issue-files": {
    missing: "the record's issue files, listed with the database's issues",
    meanwhile: "Issues lists only the database's issues",
    closes: "collab-port (the record aspect's reads, collab-port/9-11)",
  },
  assignable: {
    missing: "who can be assigned in a repository (its collaborators)",
    meanwhile: 'the Assignee filter offers only "Assigned to no one"',
    closes:
      "plat-git (Tenant's collaborators of a repository; then the directory's assignable)",
  },
  "issue-search-body": {
    missing:
      "issue and pull request search over bodies and comments, its label:, assignee:, mentions: and review-requested: qualifiers, a total, and each result's labels",
    meanwhile:
      "words match titles only, other qualifiers are ignored and the page says so, results have no count and no labels",
    closes: "plat-git (body and comment search in the reviews read)",
  },
  "code-search": {
    missing: "code and commit search in one repository",
    meanwhile:
      "a repository's Code and Commits search show no results and say it isn't available yet",
    closes: "plat-pack (a RepoDomain search route over the engine's index)",
  },
  "search-ranking": {
    missing:
      "repository search's relevance order, total count, and the in:name, pushed: and org: qualifiers",
    meanwhile:
      "results in the merged reads' order with Newest and Older, no count, and a hint and start text that name only names, without qualifiers",
    closes: "plat-fetch (@githost/rest searchRepositories over /reads/search)",
  },
  "pull-checks": {
    missing:
      "each listed pull request's failing required checks, across repositories",
    meanwhile:
      "a pull request on Pull requests never reads as waiting on its author for a failing check",
    closes:
      "plat-actors (checks on the merged reviews, or CI's commit states for a page of heads)",
  },
  "cross-repo-titles": {
    missing:
      "an issue or pull request in another repository that mentions this one: its name and title, and whether the viewer may read it",
    meanwhile:
      "mentions from other repositories are left out, so none names a repository the viewer can't read",
    closes:
      "collab-port (Issues.Source with the source's name and title, given only when the viewer may read it)",
  },
  "milestone-search": {
    missing:
      "a search of a repository's closed milestones (repo's /milestones?q= reads open ones only)",
    meanwhile:
      "the Issues list's milestone menu, searched, finds every open milestone but only the first 100 closed ones",
    closes: "collab-port (a state filter on repo's /milestones?q=)",
  },
  "ci-logs": {
    missing: "a job's log, stored or live, and its step-by-step output",
    meanwhile:
      "a job's page shows its steps and their states, without their log lines",
    closes: "plat-actors (CI log reads on repo's CI client)",
  },
  "ci-run-actor": {
    missing: "runs filtered by who started them",
    meanwhile:
      "the Actions tab filters by workflow, status and branch, with no Actor field",
    closes: "plat-actors (an actor filter on GET /ci/runs)",
  },
  "ci-run-count": {
    missing: "how many runs match, a total repo keeps rather than counts",
    meanwhile:
      "the Actions tab's runs, and a run's jobs past 100, have no count, and page by Newest and Older",
    closes: "plat-actors (run and job totals on GET /ci/runs and a run's jobs)",
  },
  "ci-control": {
    missing: "re-running, canceling and approving a run",
    meanwhile:
      "a run's page offers none of them, and a post to it says they aren't available yet",
    closes: "plat-actors (run control on repo's CI client)",
  },
  "ci-live": {
    missing: "a running job's log as it's written",
    meanwhile:
      "a running job's page shows its steps as they stand; reload for more",
    closes: "plat-actors (the live log tail on repo's CI client)",
  },
} as const satisfies Record<
  string,
  { missing: string; meanwhile: string; closes: string }
>;

export type GapId = keyof typeof GAPS;

/** What a page shows for gap `id` until it closes: `absent`, named so the test can find each use. */
export function gap<T>(_id: GapId, absent: T): T {
  return absent;
}
