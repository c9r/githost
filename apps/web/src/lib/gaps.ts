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
    missing:
      "whether the default branch has .githost/config (the Record tab) and its projects",
    meanwhile:
      "no Record tab, and New issue opens plain issues, not issue files in a project's folder (no Project select, no Done when)",
    closes: "plat-actors (Repo.View: record)",
  },
  "plan-warnings": {
    missing: "the owner's plan warnings, for the repository's administrators",
    meanwhile: "no over-plan line in the header",
    closes: "plat-actors (plans on Repo.View for admins)",
  },
  "commit-checks": {
    missing:
      "each commit's checks, rolled up, and a pull request head's check runs and required checks",
    meanwhile:
      "no check marks beside commits, and no checks in a pull request's merge box or Files changed",
    closes: "plat-actors (CI's commit states)",
  },
  watches: {
    missing: "the viewer's watches in one repository",
    meanwhile:
      "Watch shows as not watching even where the viewer already watches, and Unwatch finds a watch only among the viewer's first 100",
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
  "kept-tips": {
    missing:
      "the deleted branches whose tips repo still keeps, and restoring one (main's restore)",
    meanwhile:
      'Branches says "No branches deleted in the last 90 days." and restores none',
    closes: "plat-actors (Repo: read kept tips, restore one, with a client)",
  },
  "issue-search": {
    missing:
      "issue and pull request search across the viewer's repositories, and in one repository",
    meanwhile:
      "Involving you, and a repository's Issues and Pull requests search, say it isn't available yet and show no results",
    closes: "notify-lead (per-repository issue and pull search in RepoDomain)",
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
  "recent-repos": {
    missing: "the viewer's repositories, most recently updated first",
    meanwhile:
      "Search's links to your recent repositories pick from the first 100 you read, by id",
    closes: "plat-git (a sort on /reads/repos)",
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
  "pull-suggestions": {
    missing:
      "applying a review comment's suggested change onto a pull request's head",
    meanwhile:
      "Apply suggestion is refused with a 422 that says it can't be done here yet",
    closes: "collab-port (a route that commits a suggestion onto the head)",
  },
  "pull-overlaps": {
    missing:
      "other open work changing a pull request's files (the gateway's overlap row)",
    meanwhile: "the merge box shows no overlap row",
    closes:
      "plat-actors (an index of open pulls' changed paths, kept as heads move, answered with a cap and a count)",
  },
  "queue-pulls": {
    missing:
      "each queued pull request's title and author on its merge-queue entry",
    meanwhile:
      'a merge queue lists each entry as "Pull request #n", with no author',
    closes: "collab-port (title and author on MergeQueue.EntryVal)",
  },
  "pending-comments": {
    missing: "one comment of a pending review, by id, to edit or delete",
    meanwhile:
      "a pending comment's edit and delete are refused with a 422; the whole review can still be discarded",
    closes:
      "collab-port (ids on PendingReviewVal's comments, and their edit and delete)",
  },
  "agent-activity": {
    missing:
      "each agent's repositories count, last push and last activity, in its owner's list",
    meanwhile: "an agent's row says when it was created",
    closes: "plat-git (the owner's Tenant, for a page of agent ids)",
  },
  "members-by-login": {
    missing:
      "an org's members paged in login order (the Tenant pages them by account id)",
    meanwhile: "each page of 50 is sorted by login on its own",
    closes:
      "plat-git (the directory's members of an org, by login, with a login cursor)",
  },
  "decision-pusher": {
    missing:
      "who pushed the commit that set a decision file's `decided:` (DecisionFacts carries only its author)",
    meanwhile:
      'a decision reads "Decided by" the commit\'s author, with no word on who pushed it',
    closes:
      "collab-port (the deciding commit's first pusher on DecisionFacts, from plat-record's commit pushes)",
  },
  "comment-reach": {
    missing:
      "a comment's reach: how each agent it mentions hears it (main's reach line, interrupt or wake)",
    meanwhile:
      "the reach line's choice isn't sent with a comment on a ported page, so runner's default applies",
    closes: "collab-port (reach on repo's comment write) with runner-server",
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
