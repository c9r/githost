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
  "commit-push-ref": {
    missing: "the branch or tag a commit's push moved, on its provenance",
    meanwhile:
      'a commit\'s page says "Pushed by ada on Dec 15, verified", without "to main"',
    closes: "plat-actors (the ref on each commit's push row in provenance)",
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
      "Watch shows as not watching on a file page even where the viewer already watches",
    closes:
      "web-collab: read the repository's own list (repo's watches-client listWatches, one call) on the file page",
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
  "issue-search-body": {
    missing:
      "issue and pull request search's label:, assignee:, mentions: and review-requested: qualifiers, a total, and each result's labels (words in bodies and comments came with body-search-2)",
    meanwhile:
      "those qualifiers are ignored and the page says so; results have no count and no labels",
    closes: "plat-git (qualifiers, a total and labels in the reviews read)",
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
  "pull-suggestions": {
    missing:
      "applying a review comment's suggested change onto a pull request's head",
    meanwhile:
      "Apply suggestion is refused with a 422 that says it can't be done here yet",
    closes: "collab-port (a route that commits a suggestion onto the head)",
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
  "ci-log-download": {
    missing: "a run's logs as one ZIP (main's \"Download all logs (ZIP)\")",
    meanwhile:
      "a run's page has no ZIP link; each job's page links its raw log",
    closes:
      "plat-actors (an engine-side job that assembles a run's logs as one ZIP, streamed through api)",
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
  "ci-live": {
    missing: "a running job's log as it's written",
    meanwhile:
      "a running job's page shows its steps as they stand; reload for more",
    closes: "plat-actors (the live log tail on repo's CI client)",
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
  "invitation-agent-owner": {
    missing:
      "an owner of the org that owns an agent answering the agent's invitations (only the org's Tenant knows its owners)",
    meanwhile:
      "an org's agents' invitations aren't listed to its owners; the agent's person owner answers for it",
    closes: "plat-git (the inviting Tenant, from auth's chain on the seal)",
  },
  "comment-reach": {
    missing:
      "a comment's reach: how each agent it mentions hears it (main's reach line, interrupt or wake)",
    meanwhile:
      "the reach line's choice isn't sent with a comment on a ported page, so runner's default applies",
    closes: "collab-port (reach on repo's comment write) with runner-server",
  },
  "issue-search-reach": {
    missing:
      "a repository's issue and pull request search for a stranger, or for a reader who reaches it only because it's public (the merged reviews read the viewer's own sources)",
    meanwhile:
      "a repository's Issues and Pull requests search say it isn't available here yet, and link the lists",
    closes:
      "plat-git (a public repository's reviews, read through its own Tenant)",
  },
  "feed-depth": {
    missing:
      "what happened since the viewer last looked, past the merged reads' 100-event page (a tally since a time, or a deeper page)",
    meanwhile:
      'Home reads the newest 100 events, where main read 500 since the marker and 200 without one; past them its counts say "N+"',
    closes:
      "plat-git (a deeper events read, or counts since a time, on the merged reads)",
  },
  "feed-payloads": {
    missing:
      "in the feed's payloads: comment and review bodies, a merge's method and base, and why a ref moved",
    meanwhile:
      "Activity shows no excerpt under a comment or review, says a merge was a merge, and shows a merge's branch move as a push",
    closes:
      "collab-port (bodies, merge method and base on the events), plat-git (a reason on refs.pushed)",
  },
  "org-description": {
    missing: "an organization's description",
    meanwhile: "an organization's page has no description under its name",
    closes:
      "plat-retire (a description on auth's Account profile, set by org owners)",
  },
  "repo-people": {
    missing:
      "the teams granted a repository, for its maintainers (Tenant.repoTeams answers its admins only)",
    meanwhile:
      "a maintainer's Access page says the teams are there, not which; People, with its sources, teams and login paging, is the Tenant's own",
    closes: "plat-git (Tenant.repoTeams for a repository's maintainers)",
  },
  "token-repo-check": {
    missing:
      "which of a list of repositories the viewer can read, in one bounded read (to check a token's typed names)",
    meanwhile:
      "a token lists at most 8 repositories by name, each read as the viewer may see it",
    closes: "plat-git (a batched visibility read on repo's reads)",
  },
  "repo-row-facts": {
    missing:
      "a repository's last push (who and to which ref), its ref count and its open pull requests, on the directory's entry",
    meanwhile:
      "/repos rows say when a repository was last pushed, not who pushed or where, and no ref or pull request counts",
    closes:
      "plat-git (repo/facts into Directory.RepoEntry: lastPush, refs, openPulls)",
  },
  "deleted-by": {
    missing: "who deleted a repository, on the Directory's deleted record",
    meanwhile:
      "a deleted repository's row says when it was deleted, not by whom",
    closes:
      "plat-actors (markDeleted takes the deleter; deletedRepos returns it)",
  },
  "viewer-people": {
    missing:
      "everyone with a role on the owner's repositories from any source (a team, org membership, the base role), site administrators, and an org's people for its members",
    meanwhile:
      "/agents lists those holding a direct grant, for the person or an org's owners",
    closes: "plat-git (grantees past direct grants, for members)",
  },
  "agent-repos": {
    missing:
      "an agent's repositories with its role in each, across the Tenants it's granted on",
    meanwhile:
      "/agents doesn't say which repositories an agent writes or reads, and an agent's page has no Repositories list",
    closes: "plat-git (agent-repos)",
  },
  "agent-acts": {
    missing:
      "an agent's activity read by the kinds a page shows, at its home, so a page gets the latest 50 shown acts",
    meanwhile:
      "a session's \"What it did\" keeps the shown acts among the agent's latest 100 events, up to 50, so it can show fewer than main",
    closes: "plat-git (Tenant.agentActivity takes the kinds)",
  },

  "watch-purge": {
    missing:
      "ending a watch whose repository was deleted: its Repo answers 404, and nothing drops the Inbox's copy when the repository is purged",
    meanwhile:
      "Watching lists a deleted repository's watches with no Unwatch, and they stay after the purge",
    closes:
      "collab-watches-port (watch-delete on purge, or the Inbox ending its own copy)",
  },
  "issue-comment-total": {
    missing:
      "how many comments an issue file has, past the first page repo's record reads",
    meanwhile:
      'an issue file with more comments than one page shows no comment count, and says "More in its folder"',
    closes: "collab-port (commentsTotal on record-client's Conversation)",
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
