// The pages of the web UI that scripts/ui-shots.ts shoots and tests/ui/run.ts checks, from the
// seed's ids (scripts/seed-system.ts, seed-ci.ts). One list, so a page added here is shot for
// review and checked by the UI gate (it loads and fits its width).
/** The ids a seed leaves for the shot list (scripts/seed-system.ts, seed-ci.ts, findCommits below). */
export interface Seed {
  human: string;
  reviews: Record<string, string | number>;
  issues?: Record<string, string | number>;
  pulls?: Record<string, string | number>;
  commits: Record<string, string>;
  merged: { oid: string; method: string };
  /** Kept tips (seed-demo): spike/tile-shapes's force-pushed tip, and deleted spike/hex-index's. */
  kept?: { tip: string; deleted: string };
  ci?: {
    main: string;
    runs: Record<string, string | number | undefined>;
    jobs: Record<string, string | number | undefined>;
    /** orbit's Links runs (seed-ci): the failing run, its job, and the run that passes. */
    links?: Record<string, string | number | undefined>;
  };
  /** Runners and sessions (seed-runners). */
  runners?: {
    runner: string | undefined;
    offline: string | undefined;
    sessions: Record<string, string | undefined>;
  };
}

/** One page and state of the shot list. */
export interface Shot {
  id: string;
  title: string;
  path: string;
  auth?: boolean;
  /** Signed out with a new person's sign-in waiting for a username (auth's join cookie). */
  joining?: boolean;
  status?: number;
  focus?: string;
  hide?: string[];
}

/** The merge banner, worded as the review page words it after a merge. */
export const banner = (s: Seed) =>
  `Merged into main as ${s.merged.oid.slice(0, 8)}${s.merged.method === "fast-forward" ? ", a fast-forward" : ""}.`;

/** Every page and state. `path` may use the seed's values via functions; `auth: false` shoots signed out. */
export function shots(s: Seed): Shot[] {
  const R = (topic: string) => `/geo/atlas/pull/${s.reviews[topic]}`;
  const I = (k: string) => `/geo/atlas/issues/${s.issues?.[k]}`;
  const PR = (k: string) => `/geo/atlas/pull/${s.pulls?.[k]}`;
  return [
    {
      id: "front",
      title: "Public front page (signed out)",
      path: "/",
      auth: false,
    },
    { id: "signin", title: "Sign in", path: "/signin", auth: false },
    {
      id: "signin-next",
      title: "Sign in, redirected from a deep link",
      path: "/signin?next=%2Fgeo%2Fatlas",
      auth: false,
    },
    {
      id: "public-repo-out",
      title: "A public repository, signed out (search scoped to it)",
      path: "/rhea/field-guide",
      auth: false,
    },
    {
      id: "private-repo-out",
      title: "A private repository, signed out (not found)",
      path: "/geo/atlas",
      auth: false,
      status: 404,
    },
    { id: "docs", title: "Docs, signed in", path: "/docs" },
    { id: "docs-out", title: "Docs, signed out", path: "/docs", auth: false },
    {
      id: "docs-page",
      title: "A docs page with its outline",
      path: "/docs/using/pull-requests",
    },
    {
      id: "docs-search",
      title: "Docs search",
      path: "/docs/search?q=review",
    },
    {
      id: "doc-outline",
      title: "A Markdown document with its outline (orbit, a plan)",
      path: "/geo/orbit/blob?ref=main&path=projects%2Fgeocoding%2FPLAN.md",
    },
    {
      id: "changelog",
      title: "Changelog, signed out",
      path: "/changelog",
      auth: false,
    },
    {
      id: "pricing",
      title: "Pricing and everything you get, signed out",
      path: "/pricing",
      auth: false,
    },
    { id: "needs-you", title: "Home", path: "/" },
    {
      id: "needs-you-flash",
      title: "Home, after an action failed",
      path: "/?failed=%E2%80%9CCache%20lookups%20for%20an%20hour%E2%80%9D%3A%20The%20target%20branch%20moved%20while%20merging.%20Try%20again.",
    },
    { id: "repos", title: "Repositories", path: "/repos" },
    {
      id: "repo",
      title: "Repository front page: files and README (atlas)",
      path: "/geo/atlas",
    },
    {
      id: "record",
      title: "Record home: a record repository (orbit, .githost/config)",
      path: "/geo/orbit",
    },
    {
      id: "project",
      title:
        "A project's overview: geocoding in orbit (status, plan, what's being worked)",
      path: "/geo/orbit/projects/projects/geocoding/overview",
    },
    {
      id: "board",
      title:
        "Projects: every project's board in orbit, the picker and Board | List above it",
      path: "/geo/orbit/projects/board",
    },
    {
      id: "board-project",
      title:
        "One project's board: geocoding in orbit, its status line under the picker",
      path: "/geo/orbit/projects/projects/geocoding",
    },
    {
      id: "board-list",
      title: "The list: orbit's issues grouped by state, in priority order",
      path: "/geo/orbit/projects/board?view=list",
    },
    {
      id: "board-lanes",
      title:
        "The board in swimlanes by assignee: each person's open cards in orbit, as their queue",
      path: "/geo/orbit/projects/board?lanes=assignee",
    },
    {
      id: "board-due",
      title:
        "The board due by a date: only cards with one on or before it, and the way back to every issue",
      path: "/geo/orbit/projects/board?due=2099-12-31",
    },
    {
      id: "issue-file",
      title:
        "An issue file's page: orbit's reverse geocoding GA, its children by state, its text and who it's for",
      path: "/geo/orbit/issues/issues/reverse-ga.md",
    },
    { id: "branches", title: "Branches", path: "/geo/atlas/branches" },
    { id: "tags", title: "Tags", path: "/geo/atlas/tags" },
    { id: "releases", title: "Releases", path: "/geo/atlas/releases" },
    {
      id: "release",
      title: "A release: notes, assets, the tag's commit",
      path: "/geo/atlas/releases/tag/v1.0.0",
    },
    {
      id: "repo-scoped",
      title: "Repository overview, an agent's own notes (scout-notes)",
      path: "/geo/scout-notes",
    },
    {
      id: "repo-empty",
      title: "Repository overview, empty, long name",
      path: "/geo/quarterly-close-reconciliation-and-audit-trail",
    },
    { id: "ui", title: "Component library (/-/ui)", path: "/-/ui" },
    {
      id: "settings-profile",
      title: "Your settings: Profile (editable)",
      path: "/settings/profile",
    },
    {
      id: "settings-agents",
      title: "Your settings: Agents (one active, one revoked)",
      path: "/settings/agents",
    },
    {
      id: "org",
      title: "An organization's profile, as its owner",
      path: "/routing",
    },
    {
      id: "org-people",
      title: "An organization's Members",
      path: "/orgs/routing/people",
    },
    {
      id: "org-team",
      title: "A team with a person and an agent in it, and its repository",
      path: "/orgs/routing/teams/backend",
    },
    {
      id: "repo-people",
      title: "Who can reach a repository, and where each role comes from",
      path: "/routing/dispatch/people",
    },
    {
      id: "agents",
      title:
        "Users and agents: who works in your repositories (the org switcher)",
      path: "/agents",
    },
    {
      id: "agents-org",
      title: "Users and agents in an org you belong to",
      path: "/agents?org=routing",
    },
    {
      id: "notifications-new",
      title: "A new message to an agent, from the Inbox",
      path: "/notifications/new?to=ines/builder-7",
    },
    {
      id: "agents-stopped",
      title: "Your agents that aren't running, why, and Restart",
      path: "/agents/stopped",
    },
    { id: "orgs", title: "Your organizations", path: "/orgs" },
    {
      id: "settings-sign-in",
      title: "Your settings: Sign-in methods",
      path: "/settings/sign-in",
    },
    {
      id: "settings-instance-sign-in",
      title: "Instance settings: Sign-in (join mode, invites, providers)",
      path: "/settings/instance/sign-in",
    },
    {
      id: "settings-instance-organizations",
      title: "Instance settings: Organizations with no owner",
      path: "/settings/instance/organizations",
    },
    // Plans exist only on a host served with GITHOST_PLANS; elsewhere the page is a 404, so it is listed only then.
    ...((process.env.GITHOST_PLANS ?? "") !== ""
      ? [
          {
            id: "settings-plan",
            title: "Your settings: Plan (usage against limits)",
            path: "/settings/billing",
          },
        ]
      : []),
    {
      id: "settings-tokens",
      title: "Your settings: Tokens",
      path: "/settings/tokens",
    },
    {
      id: "settings-tokens-new",
      title: "Your settings: a new token's form",
      path: "/settings/tokens?new=1",
    },
    {
      id: "settings-tokens-ending",
      title: "Your settings: agents whose tokens end",
      path: "/settings/tokens/ending",
    },
    {
      id: "settings-agents-new",
      title: "Your settings: the new-agent form",
      path: "/settings/agents?new=1",
    },
    {
      id: "settings-agents-revoke",
      title: "Your settings: revoking an agent (Confirm)",
      path: "/settings/agents?confirm=revoke&login=ines%2Fscout",
    },
    {
      id: "org-settings",
      title: "An organization's settings, as its owner",
      path: "/orgs/routing/settings",
    },
    {
      id: "org-agents",
      title: "An org's agents, as its owner (one active, one revoked)",
      path: "/orgs/routing/agents",
    },
    {
      id: "org-agents-new",
      title: "An org's agents: the new-agent form",
      path: "/orgs/routing/agents?new=1",
    },
    {
      id: "repo-settings",
      title: "Repository settings: General",
      path: "/geo/atlas/settings",
    },
    {
      id: "repo-settings-access",
      title: "Repository settings: Access",
      path: "/geo/atlas/settings/access",
    },
    {
      id: "people",
      title: "A repository's Members: everyone with a role, from every source",
      path: "/geo/atlas/people",
    },
    {
      id: "repo-settings-delete",
      title: "Repository settings: delete (Confirm)",
      path: "/geo/scout-notes/settings?confirm=delete",
    },
    {
      id: "repo-settings-access-add",
      title: "Repository settings: add people or agents",
      path: "/geo/atlas/settings/access?add=1",
    },
    {
      id: "repo-settings-keys",
      title: "Repository settings: Keys, with none saved",
      path: "/geo/atlas/settings/keys",
    },
    {
      id: "repo-settings-keys-new",
      title: "Repository settings: saving a key",
      path: "/geo/atlas/settings/keys/new",
    },
    {
      id: "repo-settings-branches",
      title: "Repository settings: Branches",
      path: "/geo/atlas/settings/branches",
    },
    {
      id: "repo-settings-rule",
      title:
        "Repository settings: a branch rule's required checks and their sources",
      path: "/geo/atlas/settings/branches/stable",
    },
    { id: "log", title: "Ref log", path: "/geo/atlas/log" },
    {
      id: "log-branch",
      title: "Ref log of one branch, a force-pushed tip kept to restore",
      path: "/geo/atlas/log?ref=refs%2Fheads%2Fspike%2Ftile-shapes",
    },
    ...(s.kept !== undefined
      ? [
          {
            id: "log-restore",
            title: "Restoring a kept tip: the confirmation",
            path: `/geo/atlas/log?ref=refs%2Fheads%2Fspike%2Ftile-shapes&confirm=restore&archive=${encodeURIComponent(s.kept.tip)}#restore`,
          },
          {
            id: "branches-restore",
            title: "Branches: restoring a deleted branch",
            path: `/geo/atlas/branches?confirm=restore&archive=${encodeURIComponent(s.kept.deleted)}#restore`,
          },
        ]
      : []),
    {
      id: "log-many",
      title: "Ref log, many updates (orbit's week)",
      path: "/geo/orbit/log",
    },
    {
      id: "commits",
      title: "Commits on main",
      path: "/geo/atlas/commits",
    },
    {
      id: "commits-many",
      title: "Commits, 60+ on an agent branch",
      path: `/geo/atlas/commits?ref=${encodeURIComponent("refs/heads/agents/builder-7/currency")}`,
    },
    {
      id: "commit",
      title: "A commit with a body, a binary file and a long path",
      path: `/geo/atlas/commit/${s.commits.migration}`,
    },
    {
      id: "commit-merge",
      title: "The commit a merged pull request landed",
      path: `/geo/atlas/commit/${s.commits.merged}`,
    },
    {
      id: "tree",
      title: "Files at the root",
      path: "/geo/atlas/tree?ref=main",
    },
    {
      id: "tree-deep",
      title: "Files, deep directory",
      path: `/geo/atlas/tree?ref=${encodeURIComponent("agents/migration/billing-regions")}&path=src%2Fintegrations%2Flegacy-billing%2Fregion-lookup`,
    },
    { id: "wiki", title: "The wiki, on Home", path: "/geo/atlas/wiki" },
    {
      id: "wiki-page",
      title:
        "A wiki page in a folder, read by its name, in the sidebar's section",
      path: "/geo/atlas/wiki/Architecture",
    },
    {
      id: "wiki-edit",
      title: "Editing a wiki page",
      path: "/geo/atlas/wiki/Getting-Started/_edit",
    },
    {
      id: "wiki-new",
      title: "A new wiki page, from a link not written yet",
      path: "/geo/atlas/wiki/_new?name=Glossary",
    },
    {
      id: "wiki-missing",
      title: "A wiki page nobody has written",
      path: "/geo/atlas/wiki/Glossary",
      status: 404,
    },
    {
      id: "wiki-history",
      title: "A wiki page's history",
      path: "/geo/atlas/wiki/Architecture/_history",
    },
    {
      id: "wiki-recent",
      title: "The wiki's recent edits",
      path: "/geo/atlas/wiki/_history",
    },
    {
      id: "wiki-pages",
      title: "Every page of the wiki",
      path: "/geo/atlas/wiki/_pages",
    },
    {
      id: "blob",
      title: "A file",
      path: "/geo/atlas/blob?ref=main&path=src%2Findex.ts",
    },
    {
      id: "blob-binary",
      title: "A binary file",
      path: `/geo/atlas/blob?ref=${encodeURIComponent("agents/migration/billing-regions")}&path=assets%2Fmarker.png`,
    },
    {
      id: "search-repos",
      title: "Search: repositories",
      path: "/search?q=atlas&type=repositories",
    },
    {
      id: "search-commits",
      title: "Repository search: commits",
      path: "/geo/atlas/search?q=README&type=commits",
    },
    {
      id: "search-issues",
      title: "Repository search: issues",
      path: "/geo/atlas/search?q=is%3Aopen&type=issues",
    },
    {
      id: "search-pulls",
      title: "Repository search: pull requests",
      path: "/geo/atlas/search?q=is%3Aopen&type=pulls",
    },
    {
      id: "search-involving",
      title: "Search: involving you (no query: open, latest first)",
      path: "/search?type=issues",
    },
    {
      id: "search-code",
      title: "Repository search: code",
      path: "/geo/atlas/search?q=export&type=code",
    },
    {
      id: "search-unscoped",
      title:
        "Search: code asked of all githost, the line pointing to repositories",
      path: "/search?q=export&type=code",
    },
    {
      id: "blame",
      title: "Blame of a file",
      path: "/geo/atlas/blame?ref=main&path=src%2Findex.ts",
    },
    {
      id: "history-path",
      title: "History of one file",
      path: "/geo/atlas/commits?ref=main&path=src%2Findex.ts",
    },
    {
      id: "compare",
      title: "Compare a branch with main, and Open a pull request",
      path: `/geo/atlas/compare?base=main&head=${encodeURIComponent("agents/migration/billing-regions")}`,
    },
    {
      id: "compare-empty",
      title: "Compare, nothing chosen yet",
      path: "/geo/atlas/compare",
    },
    {
      id: "compare-open",
      title: "Compare a branch that already has an open pull request",
      path: `/geo/atlas/compare?base=main&head=${encodeURIComponent("fix/diacritics")}`,
    },
    {
      id: "compare-identical",
      title: "Compare a branch with itself: nothing to propose",
      path: "/geo/atlas/compare?base=main&head=main",
    },
    {
      id: "reviews",
      title: "Pull requests across repositories, open",
      path: "/pulls",
    },
    {
      id: "reviews-all",
      title: "Pull requests across repositories, all states",
      path: "/pulls?state=all",
    },
    {
      id: "reviews-empty",
      title: "Pull requests, empty filter",
      path: "/geo/scout-notes/pulls?state=closed",
    },
    {
      id: "repo-reviews",
      title: "A repository's pull requests (all states)",
      path: "/geo/atlas/pulls?state=all",
    },
    {
      id: "pulls",
      title: "Pull requests, open",
      path: "/geo/atlas/pulls",
    },
    {
      id: "queue-empty",
      title: "A branch with no merge queue (not found)",
      path: "/geo/atlas/queue/main",
      status: 404,
    },
    {
      id: "pulls-none",
      title: "Pull requests, a repository that has none",
      path: "/rhea/field-guide/pulls",
    },
    {
      id: "pulls-none-out",
      title: "Pull requests of a public repository, signed out",
      path: "/rhea/field-guide/pulls",
      auth: false,
    },
    {
      id: "actions-none-out",
      title: "Actions of a public repository with no runs, signed out",
      path: "/rhea/field-guide/actions",
      auth: false,
    },
    {
      id: "queue",
      title:
        "A branch's merge queue: three pull requests in line, merge groups built",
      path: "/geo/atlas/queue/next",
    },
    {
      id: "pull-queued",
      title:
        "A queued pull request: its place in line and its merge group's checks",
      path: PR("queued"),
    },
    { id: "issues", title: "Issues, open", path: "/geo/atlas/issues" },
    {
      id: "issues-closed",
      title: "Issues, closed (completed and not planned)",
      path: "/geo/atlas/issues?state=closed",
    },
    {
      id: "issues-filtered",
      title: "Issues filtered by label and milestone, menus",
      path: "/geo/atlas/issues?label=geocoding&milestone=1",
    },
    {
      id: "issues-empty",
      title: "Issues, no match",
      path: "/geo/atlas/issues?label=docs&assignee=none&state=closed",
    },
    {
      id: "issue-new",
      title: "New issue (triage fields)",
      path: "/geo/atlas/issues/new",
    },
    {
      id: "issue",
      title:
        "Issue with labels, assignee, milestone, comments, reactions, events",
      path: I("diacritics"),
    },
    {
      id: "issue-fixed",
      title:
        "Issue closed by a merged pull request that mentioned it (Fixes #n)",
      path: I("fixed"),
    },
    {
      id: "issue-edit",
      title: "Issue, editing the title and description",
      path: `${I("diacritics")}?edit=1`,
    },
    {
      id: "issue-closed",
      title: "Issue closed as not planned",
      path: I("w3w"),
    },
    {
      id: "issue-done",
      title: "Issue, after a comment was posted",
      path: `${I("ttl")}?done=Comment%20posted.`,
    },
    {
      id: "pull-branch",
      title:
        "Pull request from a branch: review thread with a suggestion, a loose line comment",
      path: PR("diacritics"),
    },
    {
      id: "pull-blocked",
      title:
        "Pull request into a protected branch: a required check failing and an approval missing",
      path: PR("gated"),
    },
    {
      id: "pull-radius",
      title:
        "Radius search: ines's comment on a line, builder-7's follow-up, CI green",
      path: PR("radius"),
    },
    {
      id: "pull-satisfied",
      title: "Pull request whose required gate githost ran: ready to merge",
      path: PR("satisfied"),
    },
    {
      id: "pull-reported",
      title:
        "Pull request whose required gate githost must run, reported by its author's agent",
      path: PR("reported"),
    },
    {
      id: "pull-commits",
      title: "Pull request commits",
      path: `${PR("diacritics")}/commits`,
    },
    {
      id: "pull-files",
      title: "Pull request files changed, threads under lines",
      path: `${PR("diacritics")}/files`,
    },
    {
      id: "pull-files-comment",
      title: "Files changed, line comment form open",
      path: `${PR("diacritics")}/files?line=0:RIGHT:6#f0-RIGHT6`,
    },
    {
      id: "pull-merged-commits",
      title: "Merged pull request commits",
      path: `${R("readme")}/commits`,
    },
    {
      id: "review-open",
      title: "Pull request, open, with line and general comments",
      path: R("reverse"),
    },
    {
      id: "review-approved",
      title: "Pull request approved by me, ready to merge, long title",
      path: R("billing-regions"),
    },
    {
      id: "review-rejected",
      title: "Pull request with changes requested",
      path: R("ttl"),
    },
    {
      id: "review-conflict",
      title: "Pull request with conflicts",
      path: R("intro"),
    },
    { id: "review-merged", title: "Pull request, merged", path: R("readme") },
    {
      id: "review-done",
      title: "Pull request, after an action succeeded",
      path: `${R("reverse")}?done=Comment%20posted.%20The%20author%20sees%20it%20in%20their%20event%20feed.`,
    },
    // The merge banner exists only after a POST; these show it as the redirect does, with the seed's real merge.
    {
      id: "review-merged-done",
      title: "Pull request, just merged (the merge banner)",
      path: `${R("readme")}?done=${encodeURIComponent(banner(s))}`,
    },
    {
      id: "needs-you-merged",
      title: "Home, just merged a pull request from it",
      path: `/?done=${encodeURIComponent(banner(s).replace(/^Merged /, "Merged \u201cTighten README\u201d "))}`,
    },
    { id: "search", title: "Search, no query yet", path: "/search" },
    {
      id: "search-repo",
      title: "Repository search, no query yet",
      path: "/geo/atlas/search",
    },
    {
      id: "search-results",
      title: "Repository code search with a query",
      path: "/geo/atlas/search?q=forward&type=code",
    },
    {
      id: "search-scoped",
      title: "Repository code search, qualified (path)",
      path: `/geo/atlas/search?q=${encodeURIComponent("path:src/ geocode")}&type=code`,
    },
    {
      id: "search-bad",
      title: "Repository code search, a query it can't run",
      path: `/geo/atlas/search?q=${encodeURIComponent("/[unclosed/")}&type=code`,
    },
    { id: "agents", title: "Users and agents", path: "/agents" },
    {
      id: "agent-busy",
      title: "An agent with a lot of activity",
      path: "/agents/ines/builder-7",
    },
    {
      id: "agent-repos",
      title: "An agent's repositories tab",
      path: "/agents/ines/builder-7?tab=repositories",
    },
    {
      id: "agent-activity",
      title: "An agent's activity tab",
      path: "/agents/ines/builder-7?tab=activity",
    },
    {
      id: "agent-long",
      title: "An agent with a long name",
      path: "/agents/ines/migration-planner-for-legacy-billing-v2",
    },
    {
      id: "agent-revoked",
      title: "A revoked agent",
      path: "/agents/ines/old-indexer",
    },
    {
      id: "agent-quiet",
      title: "An agent with no activity",
      path: "/agents/ines/auditor",
    },
    {
      id: "agent-confirm-revoke",
      title: "Revoke confirmation",
      path: "/agents/rhea/docs-writer?confirm=revoke#credentials",
    },
    {
      id: "agent-sessions",
      title: "An agent's sessions tab: one running, one renewed, one stopped",
      path: "/agents/ines/builder-7?tab=sessions",
    },
    {
      id: "agent-sessions-asleep",
      title: "An asleep agent's sessions, one that failed to start",
      path: "/agents/ines/scout?tab=sessions",
    },
    {
      id: "agent-session-start",
      title: "Start a session (the form)",
      path: "/agents/ines/old-indexer?tab=sessions&start=1",
    },
    {
      id: "agent-session-stop",
      title: "Stop a session (the confirmation)",
      path: "/agents/ines/builder-7?tab=sessions&confirm=stop",
    },
    {
      id: "agent-session-renew",
      title: "Renew an agent (the confirmation, with its goal)",
      path: "/agents/ines/builder-7?tab=sessions&confirm=renew",
    },
    ...(s.runners?.sessions.live !== undefined
      ? [
          {
            id: "session-live",
            title: "A running session: its transcript, tailed, with its acts",
            path: `/agents/ines/builder-7/sessions/${s.runners.sessions.live}`,
          },
        ]
      : []),
    ...(s.runners?.sessions.ended !== undefined
      ? [
          {
            id: "session-ended",
            title: "A stopped session",
            path: `/agents/ines/builder-7/sessions/${s.runners.sessions.ended}`,
          },
        ]
      : []),
    ...(s.runners?.sessions.asleep !== undefined
      ? [
          {
            id: "session-out-of-budget",
            title: "A session whose agent is out of budget",
            path: `/agents/ines/scout/sessions/${s.runners.sessions.asleep}`,
          },
        ]
      : []),
    {
      id: "agent-fund",
      title: "Funding an agent that's out of budget",
      path: "/agents/ines/scout?tab=sessions&fund=1",
    },
    {
      id: "settings-runners",
      title: "Settings: your runners",
      path: "/settings/runners",
    },
    {
      id: "settings-runners-new",
      title: "Settings: register a runner (the form)",
      path: "/settings/runners?new=1",
    },
    ...(s.runners?.runner !== undefined
      ? [
          {
            id: "settings-runner",
            title:
              "Settings: one runner, online, with sessions, folders and jobs",
            path: `/settings/runners/${s.runners.runner}`,
          },
          {
            id: "settings-runner-remove",
            title: "Settings: remove a runner (the confirmation)",
            path: `/settings/runners/${s.runners.runner}?confirm=remove#danger`,
          },
        ]
      : []),
    ...(s.runners?.offline !== undefined
      ? [
          {
            id: "settings-runner-offline",
            title: "Settings: a runner that has never reported",
            path: `/settings/runners/${s.runners.offline}`,
          },
        ]
      : []),
    {
      id: "org-audit-log",
      title: "An organization's audit log, as its owner",
      path: "/orgs/routing/settings/audit-log",
    },
    {
      id: "org-runners",
      title: "An organization's runners (none yet)",
      path: "/orgs/routing/settings/runners",
    },
    {
      id: "me",
      title: "My own profile (a user, the administrator), at /<login>",
      path: `/${s.human}`,
    },
    { id: "activity", title: "Activity (live feed)", path: "/activity" },
    // Keyboard focus (focus-visible rings): Tab once for keyboard modality, then focus the selector;
    // a viewport shot around it rather than the full page.
    {
      id: "focus-search",
      title: "Focus ring: header search",
      path: "/geo/atlas",
      focus: "#global-search",
    },
    {
      id: "focus-bell",
      title: "Focus ring: notifications bell",
      path: "/geo/atlas",
      focus: ".icon-btn.notif",
    },
    {
      id: "focus-tab",
      title: "Focus ring: a repository tab",
      path: "/geo/atlas",
      focus: 'nav[aria-label="Repository"] a[href$="/issues"]',
    },
    {
      id: "focus-table",
      title: "Focus ring: a link in a table",
      path: "/geo/atlas/commits",
      focus: "table a[href*='/commit/']",
    },
    {
      id: "focus-button",
      title: "Focus ring: a primary button",
      path: "/settings/tokens",
      focus: ".page-header-actions .btn-primary",
    },
    {
      id: "notifications",
      title: "Notifications: unread, grouped by repository",
      path: "/notifications",
    },
    {
      id: "notifications-all",
      title: "Notifications: all, read and unread",
      path: "/notifications?view=all",
    },
    {
      id: "notifications-done",
      title: "Notifications, after marking one done",
      path: `/notifications?view=all&done=${encodeURIComponent("Done with “Describe the parser”. It comes back if something new happens.")}`,
    },
    {
      id: "notifications-empty",
      title: "Notifications: inbox zero in one repository",
      path: "/notifications?view=participating&repo=geo%2Fscout-notes",
    },
    ...(s.ci !== undefined
      ? [
          {
            id: "actions",
            title: "Actions: workflow runs in every state",
            path: "/geo/atlas/actions",
          },
          {
            id: "actions-filtered",
            title: "Actions: failed runs of CI on one branch",
            path: `/geo/atlas/actions?workflow=ci.yml&status=failure&branch=${encodeURIComponent("agents/builder-7/reverse")}`,
          },
          {
            id: "actions-empty",
            title: "Actions: no runs match",
            path: "/geo/atlas/actions?actor=nobody",
          },
          {
            id: "run-ok",
            title: "Workflow run, success, jobs in stages",
            path: `/geo/atlas/actions/runs/${s.ci.runs.ok}`,
          },
          {
            id: "commit-checks",
            title:
              "A commit's checks: jobs run by githost beside an agent's report and two statuses",
            path: `/geo/atlas/commit/${s.ci.main}`,
          },
          {
            id: "run-failed",
            title: "Workflow run, failed, second attempt (re-run failed jobs)",
            path: `/geo/atlas/actions/runs/${s.ci.runs.failed}`,
          },
          {
            id: "run-attempt",
            title: "Workflow run, its first attempt",
            path: `/geo/atlas/actions/runs/${s.ci.runs.failed}?attempt=1`,
          },
          {
            id: "run-live",
            title: "Workflow run in progress (cancel)",
            path: `/geo/atlas/actions/runs/${s.ci.runs.live}`,
          },
          {
            id: "run-done",
            title: "Workflow run, after a re-run was asked for",
            path: `/geo/atlas/actions/runs/${s.ci.runs.failed}?done=${encodeURIComponent("Re-running the failed jobs and the jobs that need them.")}`,
          },
          {
            id: "job-failed",
            title: "Job log, a failed step open",
            path: `/geo/atlas/actions/jobs/${s.ci.jobs.failed}`,
          },
          {
            id: "job-ok",
            title: "Job log, success",
            path: `/geo/atlas/actions/jobs/${s.ci.jobs.ok}`,
          },
          // "Jump to latest" shows while the page is scrolled up from the tail, so a strip shot adds and
          // removes it as it scrolls: the page's height would depend on timing.
          {
            id: "job-live",
            title: "Job log, live (tailing)",
            path: `/geo/atlas/actions/jobs/${s.ci.jobs.live}`,
            hide: [".jump-latest"],
          },
          {
            id: "job-cancelled",
            title: "Job log, cancelled, with a warning",
            path: `/geo/atlas/actions/jobs/${s.ci.jobs.cancelled}`,
          },
          {
            id: "run-links",
            title:
              "orbit's Links check failing on project/geocoding (a broken link in a note)",
            path: `/geo/orbit/actions/runs/${s.ci.links?.failed}`,
          },
          {
            id: "job-links",
            title: "orbit's Links job log, the broken link named",
            path: `/geo/orbit/actions/jobs/${s.ci.links?.job}`,
          },
          {
            id: "commit-links",
            title:
              "The broken note's commit: githost's links failing, builder-7's own links shown, not counted",
            path: `/geo/orbit/commit/${s.ci.links?.sha}`,
          },
          {
            id: "commit-checks",
            title:
              "A commit with checks (jobs, an agent's check run, a status)",
            path: `/geo/atlas/commit/${s.ci.main}`,
          },
        ]
      : []),
    { id: "new-repo", title: "New repository", path: "/new" },
    {
      id: "org-teams",
      title: "An organization's teams",
      path: "/orgs/routing/teams",
    },
    {
      id: "settings-connections",
      title: "Settings, connected apps",
      path: "/settings/connections",
    },
    {
      id: "settings-notifications",
      title: "Settings, notifications",
      path: "/settings/notifications",
    },
    {
      id: "settings-watching",
      title: "Settings, watching",
      path: "/settings/watching",
    },
    {
      id: "signin-username",
      title: "Sign in, a new person chooses a username",
      path: "/join?login=sam-ortiz&provider=github&as=sam%40example.com",
      auth: false,
      joining: true,
    },
    {
      id: "signin-refused",
      title: "Sign in, refused (invite only)",
      path: "/join/refused?reason=invite&as=sam%40example.com",
      auth: false,
      status: 403,
    },
    {
      id: "signin-claim",
      title: "Claim this instance, already claimed",
      path: "/join/claim",
      auth: false,
      status: 410,
    },
    {
      id: "consent-none",
      title: "Connect an app, with no request",
      path: "/connect",
      status: 400,
    },
    {
      id: "server-error",
      title: "The error page (500)",
      path: "/500",
      status: 500,
    },
    {
      id: "not-found-out",
      title: "Not found, signed out",
      path: "/no-such-page/at-all",
      auth: false,
      status: 404,
    },
    // The seed's invitations are all answered, so these show the empty state (a 404 that names the target).
    {
      id: "invitation-none",
      title: "No pending invitation to an organization",
      path: "/orgs/routing/invitation",
      status: 404,
    },
    {
      id: "not-found-page",
      title: "Not found, outside a repository",
      path: "/no-such-page/at-all",
      status: 404,
    },
    {
      id: "not-found",
      title: "Not found",
      path: "/geo/no-such-repo",
      status: 404,
    },
  ].filter((x) => {
    // A seed step that couldn't run (seed-ci warns) leaves its ids out: skip its shots, shoot the rest.
    if (!/\/undefined(\b|$)/.test(x.path)) return true;
    console.warn(
      `ui-shots: warning: skipping ${x.id}: the seed has no ids for it`,
    );
    return false;
  });
}

/** Commits the shot list needs, found through the API: the migration commit and the merge of the merged review. */
export async function findCommits(BASE: string, seed: Seed, token: string) {
  const get = async <T>(p: string): Promise<T> => {
    const r = await fetch(BASE + p, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`);
    return r.json() as Promise<T>;
  };
  const [migration] = await get<{ sha: string }[]>(
    `/api/v3/repos/geo/atlas/commits?sha=${encodeURIComponent("agents/migration/billing-regions")}&per_page=1`,
  );
  if (migration === undefined)
    throw new Error("no commit on agents/migration/billing-regions");
  const merged = (
    await get<{ merge_commit_sha: string }>(
      `/api/v3/repos/geo/atlas/pulls/${seed.reviews.readme}`,
    )
  ).merge_commit_sha;
  return { migration: migration.sha, merged };
}
