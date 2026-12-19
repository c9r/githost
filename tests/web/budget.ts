// The web Worker's subrequest audit (charter: a small, fixed number per invocation, whatever the
// data). Every UI response carries the middleware's count, `x-githost-web-subrequests`: the
// shell's own calls (who's signed in, the unread dot) plus the page's. tests/web/run.ts records
// it for every request it makes; at the end it fails if
//   - a response lacks the header,
//   - a page under apps/web/src/pages has no ceiling here (an unaudited page),
//   - a page wasn't requested at all (a ceiling nobody measured),
//   - a request went past its page's ceiling, or
//   - a page, requested again after the worst-case seeding (more repositories than a page holds,
//     long feeds, many issues and notifications), costs over MORE_TO_SHOW more than it did before.
// A stranger's profile from the named cache is held to CACHE_HIT; a miss to its page's ceiling plus
// the cache's two calls. A stranger's page of a public repository, forwarded to the cache-enabled
// entrypoint (apps/web/src/lib/stranger-pages.ts), is held to PAGES_FORWARD in the default entry,
// and its render (x-githost-pages-subrequests, its own invocation) to its page's ceiling.
// Ceilings are what each page was measured at, at the worst cases; docs/contributing/ui.md "Budget" explains.
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const HEADER = "x-githost-web-subrequests";
/** A stranger's page served from the edge cache: the page-view charge and the cache's match. */
const CACHE_HIT = 2;
/** What a stranger's miss adds to its page: the cache's match and put. */
const CACHE_CALLS = 2;
/** A forwarded stranger's page, in the default entry: the page-view charge, the beacon, the forward. */
const PAGES_FORWARD = 3;

/** Server islands: rendered by the Worker at /_server-islands/<name>, audited by their component
 *  (relative to apps/web/src/pages, as the pages are). */
const ISLAND_FILE = "../components/docs/DocsHeader.astro";
const SPENT_FILE = "../components/spend/Spent.astro";
const ISSUE_SPENT_FILE = "../components/spend/IssueSpent.astro";
const ORDER_LINE_FILE = "../components/record/OrderLine.astro";
const ISLANDS = new Map([
  ["/_server-islands/DocsHeader", ISLAND_FILE],
  ["/_server-islands/Spent", SPENT_FILE],
  ["/_server-islands/IssueSpent", ISSUE_SPENT_FILE],
  ["/_server-islands/OrderLine", ORDER_LINE_FILE],
]);

/**
 * What a page may cost more on the same URL once there is more to show: a read it makes only when
 * something is there or past one page (who the new rows name, the totals past a full ref picker).
 * The worst case seeds over a hundred of everything, so a call per item is far past this.
 */
const MORE_TO_SHOW = 2;

/**
 * Each page's ceiling, by its file under apps/web/src/pages. A page not listed fails.
 *
 * Measured again on 2026-12-15, on serve:system: web asks the directory, the Repo, the Tenant and
 * the Account itself, where one gateway call used to answer, so a page counts one to eight more. The
 * notes beside the numbers say what a page asks for, and some of their sums are the gateway's.
 */
export const CEILINGS: Record<string, number> = {
  // A person's public profile, for a stranger: the page-view limit, the account, its public view and
  // its Tenant's repositories, plus the edge cache.
  "-/diff-view.ts": 2, // the shell's 2; a diff's whitespace switch remembers the choice in a cookie and redirects
  "-/machine/[op].ts": 5, // the agent by its login, then its Account, which carries the call to its machine (2)
  "-/profile/[...name].astro": 6,
  // What an open page polls: the shell's 2, then its reads; a tail that's refused reads the head (+1).
  "-/read/activity/[...name].ts": 7, // the login, then the tail (3)
  "-/read/events.ts": 6, // the tail (3)
  "-/read/pick.ts": 5, // Add item's # picker by words: the repository and whether the viewer may read it (2), then its issues, plus the shell's 2
  "-/read/reach.ts": 7, // the repository and the agent (one batch), its Account, the names (one batch), the viewer's role, the goal's title, plus the shell's 2
  "-/read/session.ts": 10, // the agent, its tree, the session, its budget, its activity (4)
  "-/read/transcript.ts": 8, // the agent, one page of the transcript, its goal's repository, and its words rendered (3)
  "-/ui.astro": 2,
  "404.astro": 2,
  "-/kept.astro": 2, // a save that wasn't made, with its words: counted in the page it stands for; asked for directly, the shell's alone
  "-/refused.astro": 2, // a 403 the middleware rewrites to, counted in the page it stands for; requested directly, the shell's alone
  "-/edit-conflict.astro": 2, // an edit refused because its text changed since, with both versions: counted in the page it stands for; asked for directly, the shell's alone
  "429.astro": 2, // the page-view limit's answer, a rewrite from the middleware; requested directly, a 404
  "500.astro": 2,
  "[org].astro": 10, // the login (4 with a base role) and a page of repositories (1), plus the shell's 2; to a member, the team: its members and their names (2) and its agents (1)
  "[owner]/[repo]/actions/index.astro": 8, // +1 one workflow's file, for Run workflow (writers); a run by hand +1
  "[owner]/[repo]/actions/jobs/[id].astro": 11, // +4 for a job that wrote a step summary: the summary, then its Markdown rendered as a comment's is (at most 3: link facts, accounts, the render)
  "[owner]/[repo]/actions/runs/[id].astro": 8, // +1 the run's artifacts (one page)
  // A download passes through: the shell's 2, the repository's name, the stream.
  "[owner]/[repo]/actions/jobs/[id]/logs.ts": 4,
  "[owner]/[repo]/actions/jobs/[id]/summary.ts": 4,
  "[owner]/[repo]/actions/jobs/[id]/live.ts": 5, // what an open job page polls: the shell's 2, the repository's name, the job, its live log's page
  "[owner]/[repo]/actions/runs/[id]/logs.ts": 4,
  "[owner]/[repo]/actions/runs/[id]/artifacts/[artifact].ts": 4,
  "[owner]/[repo]/actions/runs/[id]/job/[job].ts": 2,
  "[owner]/[repo]/actions/workflows/[file].ts": 2,
  "[owner]/[repo]/blob/[...path].ts": 5, // GitHub's address: the repository (2) and the refs it starts with (1), plus the shell's fixed calls; a commit or HEAD asks nothing
  "[owner]/[repo]/tree/[...path].ts": 5,
  "[owner]/[repo]/edit.astro": 10, // the repository (2), then the branch's tip and the file (2); a post saves instead (1) and asks who else did when the edits overlap (1); a preview renders (≤3); plus the shell's fixed calls
  "[owner]/[repo]/upload.astro": 12, // the repository (2), then the branch's tip and the folder (2); a post reads the folder as it was opened (1) and commits (1), and only when it's refused the tip and folder again (2) and who changed the file meanwhile (1); plus the shell's fixed calls
  "[owner]/[repo]/upload/file.ts": 5, // a file the upload page sends ahead of its commit: the repository (2), then RepoService streaming it to storage (1), plus the shell's 2
  "[owner]/[repo]/agents.astro": 8, // the repository (2), what agents said and their merged pull requests (2), the names (1), what the words point to (1), plus the shell's 2
  "[owner]/[repo]/branches.astro": 12, // 6 with the deleted branches (…/archived-refs?deleted=1); a restore's post +1, and +1 more only when it's refused for a taken name; a new branch's post +2 (the source's tip, the ref), with the lists again when it's refused
  "[owner]/[repo]/queue/[...branch].astro": 6, // repo, GET …/merge-queue?branch= (entries with titles and their merge groups' checks, from the Repo DO), plus the shell's fixed calls
  "[owner]/[repo]/deployments/index.astro": 8, // the repository (2), the environments with their newest deployments (1), the people (1); plus the shell's fixed calls
  "[owner]/[repo]/deployments/activity_log.astro": 8, // the repository (2), a page of deployments (1), the people (1); plus the shell's fixed calls
  "[owner]/[repo]/releases/index.astro": 9, // GET …/releases as html+json (notes rendered in the same call), plus the shell's and page's fixed calls
  "[owner]/[repo]/releases/new.astro": 12, // the repository (2), a preview (3) or a save (1), then the branches and tags (2); plus the shell's fixed calls
  "[owner]/[repo]/releases/edit/[...tag].astro": 12, // the repository (2), then the release, the latest, and the branches and tags (4), or a preview (3), or a save (1, 2 when someone changed it) and the branches and tags (2); plus the shell's fixed calls
  "[owner]/[repo]/releases/tag/[...tag].astro": 10, // the release by tag (html+json), the tag's commit (one commits call), plus the shell's and page's fixed calls
  "[owner]/[repo]/people.astro": 6, // GET …/collaborators?affiliation=all (a page of 100 with sources, one call), plus the shell's and page's fixed calls
  "[owner]/[repo]/tags.astro": 7, // GET /api/repos/:repo/tags (tags, dates and releases in one call), plus the shell's and page's fixed calls
  "[owner]/[repo]/blame.astro": 11, // the repository and its refs (the branch picker), the blob, its blame, its highlighting, the header's open pull request count, plus the shell's fixed calls (was 7, with no picker)
  "[owner]/[repo]/blob.astro": 10, // the repository's refs (the branch picker, +1), the blob, its highlighting, and the latest commit that touched it (one history call, limit 1), the viewer's watches here (Watch), plus the shell's fixed calls
  "[owner]/[repo]/commit/[oid].astro": 11, // +1 the slice of check runs Load more opened (checks_after), +1 repo's roll-up (…/ci/states) when one page doesn't hold them; the commit, its check runs (…/ci/commits/:oid/checks?order=state) and combined status (…/status), the people they name, the pull request it landed, plus the shell's fixed calls (was 10 before the checks were read: +1, the people)
  "[owner]/[repo]/commits.astro": 9, // refs, the page of history, the listed commits' checks rolled up (…/ci/states, one call), plus the shell's and page's fixed calls (was 8 while the checks were a gap)
  "[owner]/[repo]/compare.astro": 9, // refs, repo, compare, the open pull request for this head and base (branches, writers), plus the shell's and page's fixed calls; a refused "Create pull request" post adds POST /pulls
  "[owner]/[repo]/index.astro": 18, // the Overview: on a fork, its parent's name, whether the viewer reads it, and how the branch stands (3, lib/repo/forks.ts); who is added directly, repo (with its description), refs, the ref log (30), open pulls (100), the README, the status-and-projects summary, the status rendered, the read marker, the watches, plus the shell's fixed calls (was 10, when a root was one or the other)
  "[owner]/[repo]/record/[...path].astro": 3, // where the Record tab's pages were: a 301, past the shell's fixed calls
  // The Projects tab (lib/projects/repo-projects.ts): the repository's linked Projects. The shell's 2,
  // the repository (2), the caller's standing with its owner (1, signed in and not the owner: whether
  // the owner's private Projects show), then one directory batch, a page of 30 with the Open and
  // Closed counts (1); beside them the record's first page of project folders (1, the Folders line)
  // and, for a writer, the owner's Projects Link a project offers (1): 8 whatever the number linked.
  // A link that's refused draws the page after its write (+1); one that's made redirects first. New
  // project makes the Project at the owner's Tenant (1) and links it (1), then redirects to it before
  // any read (6); refused, the page after the make (+1). An organization's templates, for New project
  // (1). The
  // board's old posts and view keys here redirect (307, 301) to /projects/board before any read.
  "[owner]/[repo]/projects/index.astro": 10,
  "[owner]/[repo]/projects/[...path].astro": 11, // a project's board (9, below), or its overview: repo, its record summary (one Repo DO read), the status rendered, the read marker, the watches, its plan rendered, its board, plus the shell's fixed calls
  // An issue file (…/issues/<path>.md): repo, its conversation, who has worked here (whose agent a bare
  // assignee is), the file rendered, what agents said they're on about it (1) and their names (1, when
  // any did), plus the shell's fixed calls: 11. A post that's made redirects (the entry and the state).
  // A refused comment, edit, close or reopen draws the page again from the post's own read, with what
  // was typed kept: the page's 11, plus the people its comment names (1) and the refused write (1). A
  // refused delete or Convert redirects.
  "[owner]/[repo]/issues/[...path].astro": 13,
  // A folder's board (lib/board-page.ts), every project folder's at /projects/board, or one named
  // board or overview: the shell's and the repository's fixed calls, the board, the projects for the
  // picker, then the issue folder's README (or, with no board, the record, to tell a missing project
  // from an unset board): 9. A move or a drop adds the card's blob read and the commit, and redirects
  // before the README; Start a project adds POST /projects. Filters, swimlanes and the list are
  // drawn from the same board read. Elsewhere, the older address: a 301.
  "[owner]/[repo]/projects/[...path]/board.astro": 9,
  "[owner]/[repo]/board/[...path].astro": 3, // where the boards were: a 301, past the shell's fixed calls
  "[owner]/[repo]/issues/[n].astro": 13, // +2 a refused relationship, drawn with what was typed: the title search that found it (repo reads reviews) and its refused write; repo, …/issues/:n/page (issue, its timeline's window: head, Load more slice, tail), …/issues/:n/lists (menus), what agents said they're on about it (1), plus the shell's and page's fixed calls
  "[owner]/[repo]/issues/index.astro": 11,
  "[owner]/[repo]/issues/new.astro": 8,
  "[owner]/[repo]/activity.astro": 8, // 5; a restore's post +1 (…/archived-refs/restore), and +1 more only when it's refused for a taken name (one check that the suggested name is free)
  "[owner]/[repo]/log/[...rest].ts": 2, // Activity's old address, sent on: the shell's 2 alone
  "[owner]/[repo]/activity/removals/index.astro": 5, // the shell's 2, the repository (2), and on a POST the ask (1) before the redirect
  "[owner]/[repo]/activity/removals/[id].astro": 6, // the shell's 2, the repository (2), then a GET's removal and its commit (2), or a POST's confirm (1)
  "[owner]/[repo]/pull/[n]/commits.astro": 9, // 5, +1 the last page (the newest), +1 the slice Load more opened
  "[owner]/[repo]/pull/[n]/files.astro": 9, // +1 a later page of line comments (comments_page, only then); +1 the head's check-run annotations (…/commits/:sha/check-annotations, ci-runner, collab-lead ok); repo, …/pulls/:n/page (pull, reviews, review comments), …/pulls/:n/files?hl=1, plus the shell's and page's fixed calls (was 8: pull, reviews, review comments each a call)
  "[owner]/[repo]/pull/[n]/index.astro": 19, // at most, however much it holds: the shell's 2, the repository (2), the pull's page (1), its merge box, the decision held on it, GET pull, the other work on its files (4), its head's checks (2, and 1 their roll-up past 100), the people all of it names (1), its bodies as HTML (3), which other repositories it names (1), who may be assigned (1), and what someone said to it (1, left out beside a roll-up unless the viewer just sent it). run.ts's "where the work stands" drives all of it at once
  "[owner]/[repo]/pulls/index.astro": 9, // repo, the page, open and closed counts, and for "Compare & pull request" refs, the ref log (30) and the open pulls (100), plus the shell's fixed calls
  "[owner]/[repo]/reviews/[id].astro": 2,
  "[owner]/[repo]/reviews/index.astro": 2,
  "[owner]/[repo]/runs/[id].astro": 11, // at most: the shell's 2, the repository (2), the check run (1), then its annotations, the person who reported it and its summary and text rendered (at most 5), and the pull requests holding its commit (1)
  "[owner]/[repo]/invitations.astro": 5, // the caller's pending repository invitations (one call); answering is one more, then a redirect
  "[owner]/[repo]/search.astro": 9, // the repository (2), and a code or commit search (1 a repository it names, 5 at most) or an issue search (3) or a wiki's (2: its name, its index), plus the shell's fixed calls
  // +1 pending invitations, to those who manage access. A refused add or change (an old tab's, 409;
  // an organization's own agent, 422) spends its directory lookup and its Tenant call, then draws the
  // page again with what was typed: 12 at most, the same for any repository.
  "[owner]/[repo]/settings/access.astro": 12,
  "[owner]/[repo]/compare/[...spec].ts": 2, // a redirect: the shell's
  "[owner]/[repo]/releases/download/[...path].ts": 6, // the shell's 2, the repository (2), its release, the stream
  "[owner]/[repo]/branches.json.ts": 4, // the branch picker's search: the code read (1), with the shell's 2 and its claim
  "[owner]/[repo]/similar.ts": 5, // the shell's 2, the repository (2), the similar issues
  "[owner]/[repo]/settings/actions.astro": 7, // the branches page's calls, plus the secrets' names and a page of variables, and the variable being changed or a write
  "[owner]/[repo]/settings/branches/index.astro": 4,
  "[owner]/[repo]/settings/branches/[...pattern].astro": 8, // the branches page's calls, plus the rule (GET …/protection) and the default branch's latest check runs (job names): two fixed calls (collab-lead's design); a save, its one PUT of the rule
  "[owner]/[repo]/settings/index.astro": 6,
  "[owner]/[repo]/settings/keys/index.astro": 8, // the keys, whether workflows have secrets, agents' asks and the names, plus the shell's and page's fixed calls
  "[owner]/[repo]/settings/keys/asks/[id].astro": 9, // the keys, workflow secrets, the asks and the names (keysList), plus the shell's; answering or declining one more
  "[owner]/[repo]/settings/security_analysis.astro": 5, // the shell's and the repository's, then a save of push protection
  "[owner]/[repo]/security/secret-scanning/unblock-secret/[placeholder].astro": 6, // the shell's and the repository's, the placeholder, and taking its bypass
  "[owner]/[repo]/settings/mirror.astro": 9, // the mirror, then the keys and the names (or, with none, the keys to choose from), plus the shell's; a change one more
  "[owner]/[repo]/settings/keys/new.astro": 6, // a save, and the list once more when its name is taken
  "[owner]/[repo]/settings/keys/[number].astro": 10, // the key and its names; giving it, the agent by login and the write; and once that's refused, the agents to choose from and their names
  "[owner]/[repo]/fork.astro": 13, // the repository (2), the owners you may fork into (2), and making it: rest's createFork (7), plus the shell's
  "[owner]/[repo]/forks.astro": 8, // the repository (2) and a page of its forks (4: its name, the list, which the viewer reads, their names), plus the shell's
  "[owner]/[repo]/rules/[...id].astro": 5, // the repository (2) and its rules (1), plus the shell's
  "[owner]/[repo]/sync.ts": 5, // Sync fork: the repository (2) and the sync (1), plus the shell's
  // Watch or Unwatch: the session's calls, then at most your watches here and one write.
  "[owner]/[repo]/watch.ts": 6,
  "[owner]/[repo]/wiki/[...page].astro": 13, // a wiki page (lib/wiki.ts): the repository (2), its wiki's (2), the wiki's file list (1: where the page's file is), then at once the page rendered, _Sidebar.md, _Footer.md rendered and the page's last edit (4), plus the shell's fixed calls (2); the worst case is a page deleted from a folder, below; a save that overlaps: the first five, the save and whose the other was (7); one edit: the first five, its history, then the page before and after, rendered, and _Sidebar.md (9); two versions compared: those, and the edit the older one was (10); undoing one: the first five, the edit, the page before and after, and the save (9); a page that isn't there (no footer, as it shows under a page's text): the first five, _Renamed.md, _Sidebar.md, then at once the file's history at the root, the latest edits and commit search for its deletion, then, for a page that was in a folder, the deletion's files to find its path (11); renaming one: the first five, the save, the page read back if it was merged, _Sidebar.md, _Renamed.md, and the move (10)
  "[owner]/[repo]/tree.astro": 17, // on a fork, at the top, its parent and how the branch stands (3, lib/repo/forks.ts); the root lists who is added directly (+1); at the top, Code's front page: repo, refs, the ref log, open pulls, the tree, the latest commit, each entry's last commit (one tree/commits walk), README, plus the shell's; below it repo, refs (the branch picker), the tree, each entry's last commit (which names the folder's latest too) and the viewer's watches, plus the shell's
  "activity.astro": 5,
  "agents/[...name].astro": 21, // what its statuses name (1), so 21 is web's limit (lib/budget.ts) until the owner's Claude login is no longer read here and it goes back to 20; what it may use, its keys and its owner's Claude login (+2); the agent, its activity, its account, its sessions (docs/api/runners.md), and the owner's runners (names), plus the shell's, and on the Sessions tab its budget ledger; on the overview the agents it started, and, stopped, what the stop put down (+2)
  // An agent's codespace: the shell's alone; its island reads the codespace itself, through -/machine/[op].ts.
  "agents/[...name]/codespace.astro": 2,
  // A session: the agent's sessions, the transcript's first page, the agent's activity (its acts), its account, the owner's runners,
  // then its goal's repository, its words rendered (3) and its goal's title; the issue it was woken from (1).
  "agents/[...name]/sessions/[id].astro": 15,
  "agents/index.astro": 18, // at most, whatever the number of agents: your organizations (2), what each agent last said (its owners, up to four of their lists, the names: 6; again from the newest for a refused cursor, which then reads no stops), what stopped by itself (6), the titles of what the page names (1), plus the shell's 2 (lib/account/spoke.ts)
  "agents/everyone.astro": 17, // a site administrator's every agent (main's /agents, as it was): your organizations (2), the agents and people (3), the latest events (1), each agent's newest words, the decisions and pull requests ready for you (3), who and which repositories they name (2), what the agents' words point to (1), the words of the newest answers (2), plus the shell's 2 (lib/account/at-work.ts)
  "agents/stopped.astro": 8, // your organizations (1), the viewer as owner (1), the tree (again from the top for a refused cursor, 2), the sessions' moments (1), which goals' repositories the viewer reads (1), plus the shell's 2; a restart is one call and a redirect (lib/account/stopped.ts)
  "agents/tree.astro": 9, // your organizations (2), whether the viewer has agents of their own (1, when nothing was asked), below one agent its name (1), the team with its newest statuses (1), which of their issues' repositories the viewer reads (1), and for an agent its person (1), plus the shell's 2 (lib/account/team.ts readMembers)
  "orgs/[org]/settings/runners/index.astro": 11, // the org, its runners, its Claude key and who gave it, plus the shell's (registering adds one write)
  "orgs/[org]/settings/runners/[id].astro": 10, // the org, the runner, who may start agents on it, plus the shell's
  "settings/runners/index.astro": 8, // the runners, the Claude key and who gave it, plus the shell's (registering adds one write)
  "settings/runners/[id].astro": 7, // the runner, who may start agents on it, plus the shell's (a write redirects before it)
  "index.astro": 21, // web's whole budget, by design (lib/budget.ts BUDGET): the shell's 2; the review index three ways (open, requesting your review, mentioning you), when you were last caught up, and whom you answer for (1); the same owners' agents' newest words and totals (up to HOME_OWNERS each, lib/home/agents.ts) and the owners' names (1, @githost/rest/home); which Projects the issues they name are on (up to ORDER_REPOS) and the orders shown (up to ORDERS_SHOWN, lib/home/order.ts); the people and repositories named (2) and which of the ones agents name you read (1, lib/home/read.ts); a first run's 1 comes only with no agents, so never with the orders
  "new.astro": 6,
  "notifications/index.astro": 17, // the shell's 2, the page's threads (2, or 4 for one repository's), what's ready on the first page (2 or 4) and the newest 100 (2), the reader's orgs (2), so their agents go by their own names, and on the first page the pull requests their agents have waiting on them (3: the review index, their authors' and repositories' names)
  "notifications/new.astro": 4, // the shell's 2; sending, the agent by name (1) and its Inbox (1), then a redirect
  "notifications/[id].astro": 10, // the shell's, the thread, marking it read, your replies to an agent (the directory, its timeline), the reader's organizations for someone else's agent (2); a reply sends instead of reading (POST /api/v3/users/:login/messages)
  "orgs/[org]/agents.astro": 15, // the org (who you are in it: 2), what its agents last said (4; again from the newest for a refused cursor, which then reads no stops), for its owners what stopped by itself (6), the titles of what the page names (1), plus the shell's 2 (lib/account/spoke.ts)
  "orgs/[org]/settings/agents.astro": 10, // the org (who you are in it) and its agents, Settings' own (whether the host has plans, for its Billing link), plus the shell's fixed calls; an action is one write in place of a read
  "orgs/[org]/people.astro": 11, // the org (3), the shell's 2; a member reads a page of members and their names (2); an owner, members and invitations named in one call (4) and how many owners (1); an owner's change is the Tenant's write (inviting names the invitee first), then a redirect
  // A Project (GitHub's Projects v2, lib/projects/project-page.ts): the shell's 2, the directory's
  // number (1), then the Project's. /projects/:n asks its views (1) for the first, and redirects. A
  // view asks its page (1: the Grid or the roadmap, by the layout applied), which answers the tabs
  // and the caller's role too, and a cell's Load more or a group's Show more its page beside it (+1).
  // A write posts to the view (lib/projects/project-write.ts): the
  // shell's 2, the directory's number (1), then one PATCH (1); for a set the fields, which say how
  // to read its values, and the PATCH (2); for Add item the draft and its column's values (2). Then
  // it redirects (303) to the view, a request of its own. It redirects rather
  // than drawing the view in the same answer so a reload never posts again and the POST stays under
  // the GET's ceiling: drawing it there would add the page (and a Load more's cell) to the write.
  // An owner's Projects (lib/projects/project-lists.ts): the shell's 2, the owner (an organization's
  // profile 3, a person's login 1), then the page with both counts (1), whatever the number of
  // Projects, and an organization's templates for New project (1). New project makes it at the owner's Tenant (+1) and redirects. An owner of the other
  // kind redirects after one more lookup.
  "orgs/[org]/projects/index.astro": 8,
  "users/[user]/projects/index.astro": 5,
  "orgs/[org]/projects/[n]/index.astro": 4,
  "orgs/[org]/projects/[n]/views/[v].astro": 9,
  "orgs/[org]/projects/[n]/views/[v]/add.astro": 7, // the Project, then the repository and whether the viewer may read it, its issues and which are already items (or recent repositories), plus the shell's 2
  "users/[user]/projects/[n]/index.astro": 4,
  "users/[user]/projects/[n]/views/[v].astro": 9,
  "users/[user]/projects/[n]/views/[v]/add.astro": 7, // the Project, then the repository and whether the viewer may read it, its issues and which are already items (or recent repositories), plus the shell's 2
  // A Project's settings (lib/projects/project-settings.ts): the shell's 2, the directory's number
  // (1), the Project (1). A form posts one PATCH or DELETE in its place, then redirects.
  "orgs/[org]/projects/[n]/settings.astro": 5, // +1 a refused save, which reads the Project again to show it with what was typed
  "users/[user]/projects/[n]/settings.astro": 5, // +1 a refused save, which reads the Project again to show it with what was typed
  // An item's writes from its panel (lib/projects/item-pane.ts): the shell's 2, the directory's
  // number (1), a draft's PATCH (1, or 2 when only something else about the item changed meanwhile);
  // a convert saves the draft's unsaved text first (the same), names the repository (1) and converts
  // (1). Then it redirects. Refused, it draws the view with what was typed instead of redirecting,
  // which would lose it: the number, the page and the item (3), and, when someone else converted the
  // draft meanwhile, its issue's text (1) as HTML (3). A view with the panel open reads the item (1)
  // and, for an issue or pull request, its text the same way, in place of a Load more's cell.
  "orgs/[org]/projects/[n]/items/[item].astro": 13,
  "users/[user]/projects/[n]/items/[item].astro": 13,
  // A Project's workflows (lib/projects/project-workflows.ts): the shell's 2, the directory's number
  // (1), the workflows (1). A form makes one write in its place, then redirects; a new auto-add also
  // looks up the repository it names (1).
  "orgs/[org]/projects/[n]/workflows.astro": 5,
  "users/[user]/projects/[n]/workflows.astro": 5,
  // Who can reach a Project (lib/projects/project-access.ts): the shell's 2, the directory's number
  // (1), its access (1). A form also names the account in the directory (1), then one PUT.
  "orgs/[org]/projects/[n]/settings/access.astro": 5,
  "users/[user]/projects/[n]/settings/access.astro": 5,
  // A Project's fields (lib/projects/project-fields.ts): the shell's 2, the directory's number (1),
  // the field and its use, or the Project for a new one (1). A form reads the field and writes it (2);
  // a new field is one POST, and refused reads the Project (1).
  "orgs/[org]/projects/[n]/settings/fields/new.astro": 5,
  "users/[user]/projects/[n]/settings/fields/new.astro": 5,
  "orgs/[org]/projects/[n]/settings/fields/[field].astro": 5,
  "users/[user]/projects/[n]/settings/fields/[field].astro": 5,
  // A Project's insights (lib/projects/project-insights.ts): the shell's 2, the directory's number
  // (1), the chart (1), and the chart as saved (1) when the query asks for one that can't be drawn.
  "orgs/[org]/projects/[n]/insights.astro": 5,
  "users/[user]/projects/[n]/insights.astro": 5,
  // A Project's archived items (lib/projects/project-archive.ts): the shell's 2, the directory's
  // number (1), a page of items (1). A form posts one write in its place, whatever it names.
  "orgs/[org]/projects/[n]/archive.astro": 4,
  "users/[user]/projects/[n]/archive.astro": 4,
  // Making a copy (lib/projects/project-copy.ts): the shell's 2, the directory's number (1), the
  // Project (1). Its post: the number (1), the new owner by login (1), the copy (1), then a redirect.
  "orgs/[org]/projects/[n]/copy.astro": 5,
  "users/[user]/projects/[n]/copy.astro": 5,
  "orgs/[org]/invitation.astro": 5, // the caller's pending memberships (one call); answering is one more, then a redirect
  // An org's settings pages (SettingsLayout's org scope): the org (3), the sign-in info's switches for
  // the nav's Billing entry (1), the shell's 2, then each page's own.
  "orgs/[org]/settings.astro": 7, // General: saving its description is one write, then a redirect
  "orgs/[org]/settings/member-privileges.astro": 8, // the org with its base permissions (4); saving them is one write
  "orgs/[org]/settings/billing.astro": 9, // its plan, and with billing its subscription; a billing action is Stripe's redirect instead
  "orgs/[org]/teams/[slug].astro": 11, // the org (3), the team by its slug (1), a page of its members and their names (2), its first page of repositories (1), the shell's 2; an owner's change finds the team and the account again (2) and writes (1)
  "orgs/[org]/teams/index.astro": 7, // the org (directory, account, who you are in it), its teams, plus the shell's fixed calls
  "orgs/index.astro": 6, // the shell's 2, the viewer's organizations and their names (2), the invitations waiting for them and theirs (2)
  "pulls.astro": 5,
  "r/[...path].ts": 2,
  "repos.astro": 7,
  "reviews.astro": 2,
  // The search (one call), and, when a line links to your repositories, your repositories.
  "search/index.astro": 7, // an issue search that names a repository: the directory, whether you read it, the reviews, then their people and repositories
  "seen.ts": 3, // +1: moving the feed marker (PUT /user/marks)
  "settings/agents.astro": 9, // the viewer's agents (with stats), plus the orgs they're in and their names (2), and the shell's
  // The owner's connector: the shell's 2, then one call (the list, or a revoke that redirects).
  "settings/connections.astro": 4,
  "settings/codespaces/[...path].astro": 12, // a secret's form (8): auth's claim, the secret, the key, the repositories and the agents it's selected for and their names, and those to choose from (2), plus the shell's; a refused save: both claims, the secret, the store, then the form again
  "orgs/[org]/settings/secrets/[kind]/[...path].astro": 14, // the org (3) and the sign-in switches (whether Billing is listed); a secret's form (6): auth's claim, the secret, the key, the repositories it's selected for and their names, and those to choose from, plus the shell's; a refused save as a person's
  "[owner]/[repo]/settings/secrets/[kind]/[...path].astro": 8, // the repository's page reads; a secret's form: it and the key (2), plus the shell's; a save and its reply, 2
  // The shell's 2, then the sealed request's view; an answer that's refused, then shows it again (+1).
  "connect.astro": 4,
  // gh's device flow: the shell's 2, then a look (the address's charge, auth's look), or an approve
  // (repo's read of named repositories, auth's approve), or one refused that shows the request
  // again (the read, then the look's 2).
  "login/device.astro": 5,
  "organizations/new.astro": 4, // making one: the organization, then its base role, plus the shell's 2
  // Sign-in (src/signin/): the shell's 2, the instance's settings and who its invites and links
  // name; a new sign-in link is made, then shown on the page itself (+1).
  "settings/instance/sign-in.astro": 6,
  // The shell's 2 and the sign-in info, auth's word that they administer, and the list; a name
  // refused (auth, the directory, the Tenant: 3) draws the list again. While some organizations haven't
  // told their owners, the list asks four of them and is read again (+6).
  "settings/instance/organizations.astro": 14,
  // The shell's 2, the person's identities, the enabled providers.
  "settings/sign-in.astro": 4,
  "settings/index.astro": 2,
  // Every watch you keep (one Inbox DO read; the first 100), plus the shell's fixed calls; Unwatch adds its one write.
  "settings/watching.astro": 5,
  // The shell's 2, then four reads in parallel (the instance's push key, devices, watches, mutes);
  // a form's one write (two for a mute: mute, then read) redirects before them.
  "settings/notifications.astro": 7,
  // The service worker's renewal: the session's calls, then one Inbox write.
  "settings/notifications/renew.ts": 3,
  "settings/plan.astro": 3, // where Billing was: a 301, past the shell's fixed calls
  "settings/billing.astro": 3, // GET /api/v3/user/plan (plans), plus the shell's fixed calls; without plans a 404 at 2
  "settings/profile.astro": 4,
  // Agents whose tokens end: the list, and your organizations when one is another owner's (their
  // seal and sources), plus the shell's; carrying them on is one call, then a redirect.
  "settings/tokens/ending.astro": 5,
  "settings/tokens.astro": 12, // a form revoking the agents a token made: a call each, at most 10 (AGENTS_PICKED), plus the shell's; making a token: your organizations (2), the repositories named, the token, the list (2), plus the shell's
  // The public front page: one instance read. Signed out it's served at / (counted there); signed in,
  // /-/front adds the shell's 2.
  "-/front.astro": 3,
  // Pricing: public, one instance read (its name, whether joining is open, its plans). Its header
  // is the docs' island, counted on its own.
  "pricing.astro": 1,
  // /features: public, one instance read (its name), like /pricing.
  "features.astro": 1,
  // The docs: public, the same for everyone, and no API call at all. The pages are prerendered
  // (static assets: no Worker invocation, so no header; see PRERENDERED); search runs in the Worker
  // over an index bundled with it, and an address with no page gets the docs 404.
  "docs/[...slug].astro": 0,
  "docs/search.astro": 0,
  "docs/search.json.ts": 0,
  "-/docs-missing.astro": 0,
  // The changelog: prerendered like the docs, with the same header island.
  "changelog.astro": 0,
  // The web app manifest: prerendered, a static file.
  "manifest.webmanifest.ts": 0,
  // The docs' header, a server island the prerendered pages ask for: signed in, the shell's two
  // calls (who, the unread dot); signed out, none.
  [ISLAND_FILE]: 2,
  // Who put a project's first issue first, its page's island: the shell's two, the issue's history
  // (1), and who that was (1).
  [ORDER_LINE_FILE]: 4,
  // What agents spent on a repository's issues, under a project's views (program #389): the shell's two,
  // the Repo's rows (1), one readers ask per owner, at most 2, and the agents' names (2).
  [SPENT_FILE]: 7,
  // "Spent on this" in an issue's sidebar, the same reads for one issue: the shell's two, its rows
  // (1), one readers ask per owner, at most 2, and the agents' names (2).
  [ISSUE_SPENT_FILE]: 7,
  // Signing up (auth's own /signin/* sends people here): the shell's 2, and what the page shows.
  "join/claim.astro": 3,
  "join/refused.astro": 2,
  "orgs/[org]/settings/audit-log.astro": 9,
  // The shell's 2, readOrg's 4 and the Tenant's list of types; a form, readOrg and one write.
  "orgs/[org]/settings/issue-types.astro": 8,
  "orgs/[org]/settings/repositories.astro": 9,
  "settings/repositories.astro": 6,
  // Downloads, and deleted repositories to restore: the shell's 2, then what each file's header says.
  "[owner]/[repo]/archive/[...file].ts": 4,
  "[owner]/[repo]/raw.ts": 4,
  "signin.astro": 2,
  // A provider sign-in's own steps: who's asking (2), then the enabled providers.
  "join.astro": 3,
  "join/link.astro": 3,
};

/** Pages prerendered at build time: served as static assets, never invoking the Worker, so they
 *  make no subrequest and carry no header. */
export const PRERENDERED = new Set([
  "docs/[...slug].astro",
  "changelog.astro",
  "manifest.webmanifest.ts",
]);
/** A /docs address that isn't a page reaches the Worker only to be rewritten to the docs 404. */
const docsMiss = (url: string, status: number): boolean =>
  status === 404 && /^\/docs\//.test(url);

/** Every page file, and a matcher from a URL path to it: static segments beat parameters, as
 *  Astro routes them. */
export function pageRoutes(pagesDir: string) {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(astro|ts)$/.test(f)) files.push(relative(pagesDir, p));
    }
  };
  walk(pagesDir);
  const routes = files.map((file) => {
    const segs = file.replace(/\.(astro|ts)$/, "").split("/");
    if (segs.at(-1) === "index") segs.pop();
    const parts = (rest: string) => {
      const re = segs
        .map((s) =>
          s.startsWith("[...")
            ? rest
            : s.startsWith("[")
              ? "/[^/]+"
              : "/" + s.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"),
        )
        .join("");
      return re === "" ? "/" : re;
    };
    const rank = segs.map((s) =>
      s.startsWith("[...") ? 2 : s.startsWith("[") ? 1 : 0,
    );
    return {
      file,
      // A rest parameter with segments after it (`projects/[...path]/board`): Astro tries its empty
      // form in the route's own turn (`/projects/board` is that page, not `projects/[...path]`'s).
      mid:
        segs.findIndex((x) => x.startsWith("[...")) !== -1 &&
        !(segs.at(-1) ?? "").startsWith("[..."),
      re: new RegExp(`^${parts("/.+")}/?$`),
      // A rest parameter matches nothing too, as Astro's does (`record/[...path]` serves
      // `/record`), but only where no other route matches the path.
      empty: new RegExp(`^${parts("")}/?$`),
      rank,
    };
  });
  // Astro's priority: more segments first, then static before dynamic segment by segment.
  routes.sort((a, b) => {
    for (const [i, ra] of a.rank.entries()) {
      const rb = b.rank[i];
      if (rb === undefined) break;
      if (ra !== rb) return ra - rb;
    }
    return b.rank.length - a.rank.length;
  });
  const match = (path: string): string | null => {
    // split always yields a first element; the default is never taken.
    const [beforeQuery = ""] = path.split("?");
    const p = decodeURI(beforeQuery);
    // /docs is the docs home, a static asset prerendered from docs/[...slug] with an empty rest,
    // answered before any route ([org] would otherwise match it here).
    if (p === "/docs") return "docs/[...slug].astro";
    return (
      routes.find((r) => r.re.test(p) || (r.mid && r.empty.test(p)))?.file ??
      routes.find((r) => r.empty.test(p))?.file ??
      null
    );
  };
  return { files, match };
}

/** The recorder run.ts feeds every UI response to. */
export function budgetRecorder(pagesDir: string) {
  const routes = pageRoutes(pagesDir);
  const files = [...routes.files, ...ISLANDS.values()];
  const match = (url: string): string | null =>
    ISLANDS.get(url.split("?")[0] ?? "") ?? routes.match(url);
  const missing: string[] = []; // responses without the header
  const over: string[] = []; // responses past their page's ceiling
  const unknown = new Set<string>(); // paths no page matches (404s from the catch-all are "404.astro")
  const max = new Map<string, number>(); // page file → most seen
  // "METHOD url" as one viewer asked it → most seen, before the worst case. By viewer (their session, "" signed
  // out), so the worst case's pass compares a page with itself as the same viewer read it: a visitor's page
  // and a member's make different calls whatever the data (pl-org's project settings, 0 then 4).
  const byUrl = new Map<string, number>();
  const asked = new Set<string>(); // "METHOD url", whoever asked: what the worst case asks again
  let phase = "before";
  const grew: string[] = [];
  /** Page file → the checks that requested it (tests/web/pages.json): what a change to a page should run. */
  const checks = new Map<string, Set<string>>();
  let checking = "";
  return {
    /** The page file a URL is served by, as the map names it; null where none is. */
    pageOf(url: string): string | null {
      return match(url);
    },
    /** The check now running, whose requests are its own; "" between checks (the suite's setup). */
    checking(name: string) {
      checking = name;
    },
    /** Each page file requested within a check, and by which checks, sorted: tests/web/pages.json. */
    pages(): Record<string, string[]> {
      return Object.fromEntries(
        [...checks.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([f, names]) => [f, [...names].sort()]),
      );
    },
    record(
      method: string,
      url: string,
      res: { headers: Headers; status: number },
      viewer = "",
    ) {
      if (
        url.startsWith("/_astro/") ||
        /^\/(favicon[^/]*|icon-[^/]*|app-icon-[^/]*)$/.test(url) ||
        url.startsWith("/api/") ||
        url.startsWith("/signin/") || // auth's: /signin alone is a page
        url.startsWith("/acceptance/agents") ||
        url === "/acceptance/repos"
      )
        return;
      // Its page, for the map of which checks request which pages: the worst-case pass requests every
      // page again from one check, so only what checks request before it counts.
      if (checking !== "" && phase === "before") {
        const page = docsMiss(url, res.status)
          ? "-/docs-missing.astro"
          : match(url);
        if (page !== null)
          checks.set(page, (checks.get(page) ?? new Set()).add(checking));
      }
      let h = res.headers.get(HEADER);
      const asset = match(url);
      if (
        h === null &&
        res.status === 200 &&
        asset !== null &&
        PRERENDERED.has(asset)
      )
        h = "0";
      if (h === null || !/^\d+$/.test(h)) {
        missing.push(`${method} ${url} (${res.status})`);
        return;
      }
      // A stranger's page from the edge cache (apps/web/src/middleware.ts, x-githost-cache): a hit
      // is the page-view charge and the cache, nothing else; a miss is the page plus its two cache
      // calls (match, put), held to the page's ceiling without them.
      const cache = res.headers.get("x-githost-cache");
      if (cache === "hit") {
        if (Number(h) > CACHE_HIT)
          over.push(
            `${method} ${url}: ${h} > ${CACHE_HIT} (an edge-cache hit)`,
          );
        return;
      }
      // Forwarded: the default entry's own calls here, and the render's against its page below.
      let n = Number(h) - (cache === "miss" ? CACHE_CALLS : 0);
      if (cache === "pages") {
        if (Number(h) > PAGES_FORWARD)
          over.push(
            `${method} ${url}: ${h} > ${PAGES_FORWARD} (a forwarded stranger's page)`,
          );
        const rendered = res.headers.get("x-githost-pages-subrequests");
        if (rendered === null || !/^\d+$/.test(rendered)) {
          missing.push(`${method} ${url} (${res.status}, its render's count)`);
          return;
        }
        n = Number(rendered);
      }
      // A page that answers 404 (Astro.rewrite) is still that page's invocation: count it there.
      const file = docsMiss(url, res.status)
        ? "-/docs-missing.astro"
        : match(url);
      if (file === null) {
        unknown.add(url);
        return;
      }
      max.set(file, Math.max(max.get(file) ?? 0, n));
      if (CEILINGS[file] !== undefined && n > CEILINGS[file])
        over.push(`${method} ${url}: ${n} > ${CEILINGS[file]} (${file})`);
      const k = `${method} ${url}`;
      const seen = `${viewer}\n${k}`;
      if (phase === "before") {
        byUrl.set(seen, Math.max(byUrl.get(seen) ?? 0, n));
        asked.add(k);
      } else if (byUrl.has(seen) && n > byUrl.get(seen)! + MORE_TO_SHOW)
        grew.push(`${k}: ${byUrl.get(seen)} → ${n} with more data (${file})`);
    },
    /** GET URLs seen so far, to request again after the worst-case seeding. */
    urls() {
      return [...asked]
        .filter((k) => k.startsWith("GET "))
        .map((k) => k.slice(4));
    },
    worstCase() {
      phase = "after";
    },
    /** `whole`: every check ran, so every page should have been requested, and what grew is growth. */
    report(whole: boolean) {
      const problems: string[] = [];
      for (const m of missing) problems.push(`no ${HEADER} header: ${m}`);
      for (const f of files)
        if (CEILINGS[f] === undefined)
          problems.push(
            `unaudited page: ${f} (add it to CEILINGS in tests/web/budget.ts)`,
          );
      for (const f of Object.keys(CEILINGS))
        if (!files.includes(f))
          problems.push(`a ceiling for a page that doesn't exist: ${f}`);
      // 404, 429, 500, -/refused, -/kept.astro and -/edit-conflict.astro render inside another page's invocation
      // (a rewrite, a throw), so they're counted there; their ceilings bind only a direct request.
      for (const f of files)
        if (
          whole &&
          !max.has(f) &&
          f !== "404.astro" &&
          f !== "429.astro" &&
          f !== "500.astro" &&
          f !== "-/refused.astro" &&
          f !== "-/kept.astro" &&
          f !== "-/edit-conflict.astro"
        )
          problems.push(
            `never requested: ${f} (request it at its worst case in tests/web/run.ts)`,
          );
      // Growth with data is measured against what the whole suite made before the worst case: run alone, a page
      // first read with whole kinds of data missing (no queue, no runs) grows by reading them, which says nothing
      // about how it scales. Its ceiling still binds.
      problems.push(...over, ...(whole ? grew : []));
      for (const u of unknown) problems.push(`no page matches ${u}`);
      const table = files
        .map(
          (f) =>
            `${String(max.get(f) ?? "-").padStart(3)} / ${String(CEILINGS[f] ?? "-").padStart(2)}  ${f}`,
        )
        .join("\n");
      return { problems, table };
    },
  };
}
