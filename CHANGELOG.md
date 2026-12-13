# Changelog

What changes for someone running their own githost ([docs/selfhost/index.md](docs/selfhost/index.md)), release by release. Releases are git tags, made only on commits that passed githost's acceptance battery.

Versions are below 1.0. A release that needs something from operators bumps the minor version (0.3 → 0.4); other releases bump the patch version. Read the sections between your version and the new one before upgrading. Each section flags:

- **Action:** something to do before or after running `pnpm selfhost`.
- **Migrations:** schema changes. `pnpm selfhost` applies them, and rolling back one release stays safe, except where a section says otherwise (for example, a Durable Object class deleted or renamed).
- **Secrets:** secrets added, removed or to rotate.
- **Config:** new or changed settings in `githost.config.jsonc` or the generated wrangler config.

## Unreleased

## v0.7.9 (2026-12-13, bb7e34c7)

- **Fix — Security:** a role granted only through a team was denied once a repository granted more than 500 teams: authorization read at most 500 of the repository's team grants, and a member of a team past them got nothing from it (pushes, reads of a private repository, `permission`). A repository now reads the grants of the caller's own teams (and an agent's chain's) by team id, every one. Branch protection reads every protected pattern's rule (past 100, a pattern's lock and linear history were lost on pushes, and past 200 rules the merge check could apply the default rule), and a list of more than 100 protected patterns is now refused with 422. The merge check reads every reviewer's latest verdict (past 100, a request for changes could be missed); a new reviewer past 100 on one pull request is refused with 422. A push moves every open pull request from its branch (past 100 one could keep its old head); opening or reopening one past 100 from one branch is refused with 422. Removing a reviewer, or their direct review, closes every review decision they hold on it, not the first 10. A code owner's team approval counts whatever number of teams the approver is on. **Migrations:** Repo DO migration access/3 (an index on team grants' team ids). No action needed.
- **API:** lists that stopped at 500 page through every row: `GET /api/v3/orgs/:org/teams`, `…/teams/:team_slug/members`, `GET /api/v3/user/orgs`, `GET /api/v3/repos/:owner/:repo/teams` and `…/collaborators?affiliation=direct` follow `page`, or the `Link` header's `next` (`after`, the last key), to the end; `GET /api/v3/user/memberships/orgs` pages with `page`/`per_page`, pending first; the legacy `GET /api/orgs/:org/teams`, `…/teams/:slug/members` and `GET /api/me/orgs` take `after` and `limit` (500 when not given). `GET /api/orgs/:org` and `GET /api/repos/:repo` still list the first 500 teams and grants, and say `teamsMore`/`grantsMore` when there are more. A team, a membership, an assignee or a reviewer past 500 is found by name. `GET /api/v3/repos/:owner/:repo/teams` no longer lists a grant whose team is gone or was made again under its slug (it granted nothing). No action needed.
- **API — search:** signed out, `/api/v3/search/code`, `/search/commits` and `/search/issues` answer when every `repo:` names a public repository, as its pages do, scrubbed as any anonymous answer and counted against the address's anonymous limit, in the same number of subrequests as signed in. A private or missing repository answers a signed-out search 404 (was 401), as its pages do. A search without `repo:` still asks for one. No action needed.
- **API — record:** an issue file's comments are the Markdown files beside it, `issues/<slug>/<date>-<author>.md` next to `issues/<slug>.md`. They're never cards. `GET /api/repos/:repo/record/conversation?path=` reads an issue and a page of 50 comments, each with who added it (from the adding commit), with a cursor. Board cards gain `comments`, `last_comment` and `activity` ([Conversations](docs/api/record.md)). **Migrations:** record migration 8. The issue index rebuilds once on the next push. No action needed.
- **Development:** githost's repository is a Claude Code plugin marketplace (`.claude-plugin/marketplace.json`), with githost's plugin in `plugins/githost`: it will deliver what settled for an agent into its Claude Code session once githost's notifications long poll (`take_delivery`, `ack_delivery`) lands. The gate has a `plugin` suite. No action needed.

## v0.7.8 (2026-12-13, 62237bff)

- **Fix — scale:** `GET /api/agents` read every account in the directory database for anyone not a site administrator (a scan, not an index), and an administrator's lists, `repo:` and `user:` searches looked repositories up by lowercased name without an index. Each is now found by an index, and a test holds every such query to its plan. **Migrations:** accounts database 9 (indexes, and the `agents` view's `name_lc`). No action needed.
- **Development:** `pnpm install` reuses the native engine and runner binaries across checkouts. A build keeps what it compiles in a per-user cache (`~/Library/Caches/githost/bin` on macOS, `~/.cache/githost/bin` on Linux, or under `$XDG_CACHE_HOME`), and a fresh clone of the same Rust sources copies them instead of compiling for about three minutes. Only your own builds fill it, nothing is downloaded into it, and a cache directory others can write is not used. `GITHOST_BIN_CACHE=off` turns it off ([Building githost locally](docs/contributing/building.md)). No action needed.
- **Development:** the gate's lint suite runs `pnpm lint`, the whole of `.oxlintrc.json`, type-aware: strict booleans with no allowances, no unnecessary conditions or type assertions, no `any` or unsafe use of one, type-only imports. A declaration file may name a module's types with `import()`. `pnpm lint:correctness` and `lint:gate` are gone. No action needed.
- **Fix — API:** requests that weren't the expected shape were taken on trust, and now get a 4xx: a restore's manifest of the export format but not an export's shape threw (now 422, naming what an export's manifest holds); `POST /api/oauth/consent` with a body of `null` was a 500 and an array a 410 (both now 400, like bad JSON); and a restore upload's `complete` passed its `parts` to R2 unchecked (now 400 unless each is `{partNumber, etag}`). No action needed.
- **Fix — API:** completing an import (`POST /api/repos/<r>/imports/<id>/complete`) with a `null` body answered 500, and an update whose `old` wasn't a 40-hex id went to the engine unchecked; both are now 400. An empty `git push -o title=` to `refs/for/*` titled the pull request ""; it is now no title, and the commit's subject names the pull request. No action needed.

## v0.7.7 (2026-12-13, f58bfe9e)

- **Fix — `pnpm acceptance:serve`:** the local server no longer reloads when files change during a run. A reload answered a request in flight with 503 ("Your worker restarted mid-request"); serve serves one build for its whole life. No action needed.

## v0.7.6 (2026-12-13, d8f7438e)

- **Security — sign-in and connections:** with `AUTH_SECRET` unset, the sealed values that OAuth consent reads (`/api/oauth/*`) were checked against a key anyone could compute. An empty secret now verifies nothing and seals nothing. `pnpm selfhost` always sets `AUTH_SECRET`; an instance deployed without it now refuses those requests instead of trusting them. No action needed.
- **API — MCP:** `view_decide` answers a new `binding` for the decision as it now is, so a view can change the answer it just gave; the old binding stays refused as stale. No action needed.
- **Fix — API:** a collaborator's or a team's `permission` of `constructor` (or any name every object has) was accepted, and made an invitation or grant that gave nothing; it's now refused with 422 like any unknown permission. No action needed.
- **API:** a site administrator's `GET /api/agents` says how many repositories each principal reaches (`reposCount`, the number `GET /api/v3/user/agents` gives as `repos_count`), kept by each account's home tenant as access changes and read in one more D1 query per page. A tenant counts its people as it next wakes after the upgrade. **Migrations:** Registry migration registry/9, Tenant migration tenant/9, accounts database 8. No action needed.

- **Fix — CI:** a repository's alarm ran CI's step without the repository's name, and right after a repository was created it logged `ci watchdog: not an owner/name` and skipped that step. The alarm now names the repository from the Repo DO's own identity, and a repository not yet created has no CI step. No action needed.
- **UI:** a Watch toggle on folder, file and project pages, and a board page for a project's issues, its columns in sentence case. Signed out, the header shows only what works for a stranger: the mark, Docs, Sign in, and Get started where joining is open. The last square panels take the container's radius, phone segmented controls keep their icons, and a flash draws only its own border. No action needed.

## v0.7.5 (2026-12-13, c15f1591)

- **API — MCP:** decide in the chat: a client that draws views (MCP Apps) gets `show_decision(repo, item)`, which draws the decision with a button for each option, and the view's own `view_decide(binding, option)`, whose commit is yours, labeled `Via: view`. A tap decides only the file as it was shown: a changed file is refused as stale. 2025 clients get a signed `Mcp-Session-Id` that remembers whether they draw views. No action needed.
- **API and UI:** an issue or pull request timeline's assigned, unassigned, review_requested, review_request_removed and auto_merge_disabled events carry `handed_from` (a user) when a retired agent's work was handed back, and the pages read "handed back from …". The pull request page's review sheet folds to "You approved <sha>" once your latest review approves the head. No action needed.

## v0.7.4 (2026-12-13, 643ba554)

- **Security — MCP:** a connecting app's `client_name`, from its own metadata document, is one plain line wherever githost shows or writes it (the consent page, Settings → Connections, a commit's `Via-Client:` trailer): runs of whitespace, control, line-separator and format characters, bidi overrides included, become one space. A name can no longer add a trailer to your commit or reorder what the consent page shows. No action needed.
- **API — MCP:** a connection has its own tools, acting as you: `repos`, `program_status`, `record` (files, directories, history and diffs, by `read`), `project`, `board`, `decision`, `search`, and `decide(repo, item, choice)`, whose commit is yours and ends with `Via: claude-chat` and `Via-Client: <the app>`. `serverInfo` adds a description, the website and icons. Authorize sends a browser only to an https redirect, or http on loopback, with no fragment; a client document's other `redirect_uris` are left out. No action needed.
- **API:** a branch's `ahead` and `behind` (the record's branches and project branches), and the commits counted as a branch's own, no longer trust commit dates: shared commits no longer count as a branch's own when the default branch's commits are dated older than the branch's. No action needed.

- **Security — access:** a collaborator whose login is `constructor` (or another name an object inherits) is checked against its own grant; it used to read the object's prototype, which happened to come out right. No action needed.
- **API — MCP:** `show_decision`, for hosts that show MCP Apps (such as Claude chats): the question with each option as a button, the recommendation marked as on the web, a tap that decides in place, in the host's theme. Relative times read forward for future moments ("in 30 d"). No action needed.
## v0.7.3 (2026-12-13, bccd7367)

- **API — MCP:** connect an app such as a Claude chat to githost's MCP server as yourself. githost is its own OAuth 2.1 authorization server: discovery metadata, clients identified by their metadata documents, a consent page, PKCE codes, rotating refresh tokens. A connection's tokens work only at `/mcp`, and you end one under Settings → Connections. **Migrations:** Account migration 9 (connections, their codes and tokens). Nothing else to do: `AUTH_SECRET`, which `pnpm selfhost` already sets, signs the consent request.
- **UI:** the Overview's "since your last visit" and Mark all as read follow the person across devices, on the same server-side read marker as the Record home (it used a browser cookie). No action needed.
- **Fix — API:** search's `sort=constructor` (repositories, issues, commits; also the Actions cache list) and a `constructor:` qualifier in `q` answered 500; an unknown sort is now no sort and an unknown qualifier a search word, as for any other name. No action needed.
- **API:** `GET /api/v3/repos/{owner}/{repo}/commits/{commit_sha}/pulls` lists the pull requests associated with a commit, as GitHub does: those that landed as it (`merge_commit_sha`, so a merge, a squash or a rebase) and the open ones whose head it is; a branch name stands for its tip. **Migrations:** Repo migration core/4 (an index on the merged commit). No action needed.
- **API:** watches. `PUT`/`DELETE /api/v3/repos/{owner}/{repo}/watches/{id}` with `{paths, ref?}` (up to 10 path globs on one branch, the default branch unless named), and `GET /api/v3/user/watches` with each one's `last_rang_at`. When someone else's push, server-side commit or merge changes a watched path, the watcher gets one notification (reason `watch`, one thread per watch, with githost's `watch` naming the range and paths); later changes only widen the unread thread, and reading it re-arms the watch. Your own commits never ring. `GET /notifications` takes `reason=` (ours). Read markers: `PUT /api/v3/user/marks/{thing}` keeps one marker per person per thing, forward only. **Migrations:** Repo migration watches/1, Inbox migration inbox/7. No action needed.
- **API:** reordering is quiet: an issue file whose change touched only the board's order key rings no watch; a move to another column, or an edit with it, rings. The issue index's `changed_keys` gains `#body` when the text after the front matter changed. **Migrations:** Repo migration watches/2. No action needed.
- **API — MCP:** `watch`, `unwatch`, `watches`, `notifications` and `read_notification`, each its route. No action needed.
- **Behavior — API:** `GET /api/pulls` reads an empty `repo`, `state`, `kind` or `after` as absent, as `/api/events` already did; an empty `repo` used to list nothing. No action needed.

## v0.7.2 (2026-12-13, 260506e2)

- **UI:** a decision has its own page, `/<owner>/<repo>/decisions/<path>`, made for a phone first: the question, each option to choose, the recommendation, who asked and any feedback. Docs pages carry githost's own header, signed in or out, and stay prerendered. Signed out, an issue list offers no New issue button. No action needed.
- **API:** a project's issues are read from its branch (`project/{name}`) whenever it exists, as its status is, so an issue filed or moved on a project's branch is on the board with that push. Cards gain `branch` (null for the default branch). The root's issues and every decision stay on the default branch. A `README.md` in an issue or decision folder describes the folder and is no longer a card: the board's `description` and the record's `decisions.description`. **Migrations:** Repo migration record/7; the first record pass after it rebuilds the issue index. No action needed.
- **Security — agents:** a restore that gives an agent a grant it can't read (`false`, `0`, `""` or another malformed value) now leaves the agent with no access until an administrator sets its grant, as a grant to come does; it used to read as no grant, which left the agent limited only by its roles. A stored grant's empty `refs` list allows no ref, everywhere it's read. No action needed.

## v0.7.1 (2026-12-13, d3b93787)

- **API:** a decision's `asked_by` and `feedback` come from commit authors, not pushers, so a mirror that pushes everyone's commits as one identity names the right people: `asked_by` is the author of the commit that added the file, and `feedback` the author of the newest commit that added text under `## Feedback`. Each is now `{login, name, at, pushed_by}` (was `{login, at}` and `{by, at}`), with `pushed_by` set when someone else pushed the commit. A rebuilt index finds its askers in history too. **Migrations:** Repo migration record/6; the first record pass after it rebuilds the issue index. **Action — API clients:** read `feedback.login` where you read `feedback.by`.

## v0.7.0 (2026-12-13, c69e99ee)

- **API:** a decision says who asked it (`asked_by`: the pusher of the push that first brought it into the record) and whether feedback waits on the asker (`feedback`: text someone else added under `## Feedback`, until the asker next changes the file); the asker's `for_you` lists their decisions with feedback. **Migrations:** Repo migration record/5. No action needed.
- **Behavior — UI and API:** signed-out people can browse a public repository's pages read-only, as on GitHub: code, history, issues, pull requests, releases and Actions. Its people, settings and search, the Overview, notifications, profiles and every write still ask for sign-in. Signed out, a private repository reads exactly as one that doesn't exist (404). A stranger reads nothing about people beyond what git records: no agent owners, no on-behalf-of or delegation, and no grants or teams. Who has access to a repository is now shown only to those in it: someone reading it only because it's public, signed in or not, sees its owner, repo detail answers `grants` and `teams` as `null`, and the collaborators API answers 403. A repository's notifications answer 401 without a credential. Signed-out page views count against the existing `ANON_LIMITER` per client (an IPv6 /64 is one client), 60 a minute. No action needed.
- **Behavior — API:** `POST /api/principals` with an empty `owner` for an agent is a 422 ("owner must be a user or organization"), as an unknown owner already was; it used to create an agent whose owner was the empty string. An administrator's caps naming a field that isn't one (`constructor`, say) are a 422 too. No action needed.
- **API — MCP:** `decide` sets `decided` on a decision file for the person deciding and keeps every other line. A decision tool's `page` links to the decision file's page and a board's to its project's page, since neither has a page of its own yet. `brief` keeps the record's `issues`. No action needed.
- **API:** the record's `issues.for_you` lists the viewer's open issues assigned to them (`assignees`, and the board's column, or `state`, not `done`), on the root's page and a project's. No action needed.
- **API:** the record's `places` is renamed `config`, beside `config_error` and `config_warnings`: what githost read from `.githost/config`, now with the `issues` and `decisions` folders. **Action — API clients:** read `config` where you read `places`.
- **Action — accounts:** `docs` is now a reserved login, because every instance serves its documentation at `/docs`. If an account on your instance holds it, it answers 404 in the browser, the API and git after the upgrade and can't sign in; its data stays stored. `pnpm selfhost` names such an account and refuses until you've moved what it needs and rerun with `--accept-reserved` (see docs/selfhost/upgrading.md, "Logins a release reserves").
- **UI:** the documentation is served at `/docs`, readable signed out: each page from `docs/` with a sidebar by section, an on-page contents column, previous and next, and screenshots in the reader's light or dark theme. Search is at `/docs/search` and works without JavaScript. A docs page makes no API call. Error messages and empty states link to their page. `documentation_url` in API errors points at this instance's `/docs`. No action needed.

## v0.6.3 (2026-12-13, 4f46b100)

- **UI:** night is a moonlit blue-gray, a warm blue leaning toward violet, in place of the warm charcoal; the dark theme color, the night app icon and the dark lockups follow it. Headings and labels say plainly what's there: Agent activity, In progress, Open questions, Ready to merge, Review, Status, Recent activity, and the rest of the product with them. Headings above a panel start where the panel's text starts. On a record, the changes since this browser last looked come first, and a plan with a generic heading is named by its path. No action needed.
- **API — MCP:** tools for a record's projects, boards and decisions (`project`, `board`, `decision`, `ask_decision`, `record_reported_decision`). `repos` gives each repository's `full_name`; `commit_files` can start a branch `from` a commit (refused for a blob, a tree, or a commit only a fork has), and needs no `expect` when every edit gives its base; `search` returns the matching lines; `record` and `project` have a brief form. No action needed.
- **Behavior — API:** `POST /files` to a branch that doesn't exist, without `from`, is a 404 that says to name `from`, before any 409 for a moved tip. No action needed.
- **API:** boards: `GET /api/repos/:repo/record/board[?project=<path>]` reads each project's issue files (Markdown with front matter) into a board, in columns by state and ordered by rank, rolled up from the projects below (50 cards a column, with each column's total). The issue folder, column and order come from `.githost/config` (`issues:` and `board:`); without them there is no board (404). The engine keeps the index current on each push. **Migrations:** Repo migration record/3. No action needed.
- **API:** decisions: a Markdown file in a folder `.githost/config` names (`decisions:`) asks a question with `options`, and is answered by a commit that sets `decided`. The record summary lists open and decided ones on each page, with the open ones asking the viewer, and `GET /api/repos/:repo/decisions/<path>` reads one: its options, its body, the commit that decided and who pushed it as githost witnessed it, and whether the viewer may decide it. **Migrations:** Repo migration record/4. No action needed.
- **Development:** githost is TypeScript only: a check refuses any `.js`, `.mjs`, `.cjs`, `.jsx`, `.mts` or `.cts` file, the UI tests included. No `any` and no `as unknown as` anywhere in its TypeScript, oxlint's correctness rules are one of the checks, and `CLAUDE.md` at the root holds the coding standards. No action needed.
- **Docs:** plain words throughout, and the record's projects documented as directories, with `branch:` and `projects` include and exclude. No action needed.

## v0.6.2 (2026-12-13, 81564cd2)

- **UI:** each project in a record has its own page at `/<owner>/<repo>/record/<path>`: its status, its sub-projects and its changes. The name's "i" takes Host Grotesk 600's own dot, the last of the stones. No action needed.
- **Config — record:** projects are directories: any directory with a `status:` or `plan:` file is a project, at any depth, narrowed by `projects: {include: [globs], exclude: [globs]}`. The old `projects: [folders/]` list is ignored with a warning; drop it. See docs/using/record.md.
- **API:** in the record summary, a project is a directory with its own status document, nested as deep as it goes, and `GET /api/repos/:repo/record?project=<path>` is a project's page: its status and plan, the projects below it, and its activity on any branch. Walks are bounded, and a summary that stopped early says so (`projects_truncated`). **Migrations:** Repo migration record/2. No action needed. A "For you" heading may also be followed by a colon or a space ("For you: review").
- **Behavior — API and UI:** a project's branch defaults to `project/{name}` when `.githost/config` has no `branch:`; `branch: none` turns it off. A record recomputes on its next push. No action needed.
- **API:** a branch's ahead and behind say which walk stopped early (`ahead_capped`, `behind_capped`; `capped` is still either), so a branch far behind the default branch shows its own count. No action needed.

## v0.6.1 (2026-12-13, 9de2f3a8)

- **UI:** githost's mark is the curl-G, beside the name in the header, leading the phone drawer, and as the favicon, app icons, social card and README header; the stones are gone, and the front page is set in type for now. The name reads "githost", lowercase, wherever a person reads it. Panels sit on their own surface rather than inside borders, links are softer, and focus is a ring with a halo, buttons included. No action needed.
- **Development:** main passes oxlint's correctness rules. A webhook whose `config.secret` is an object is refused with 422 instead of being stored as text. No action needed.
- **Docs:** the documentation is organized by reader in `docs/`: `index.md`, `start/`, `program/`, `using/`, `api/`, `selfhost/` and `contributing/`. `docs/API.md` is split by its sections into `docs/api/` (headings unchanged, so anchors hold), and `docs/API.md` now lists where each section went. `docs/SELFHOST.md` is `docs/selfhost/index.md`; DEPLOY, SIGNIN, UPGRADING, BACKUP and RETENTION moved beside it; `docs/UI.md` is `docs/contributing/ui.md`. The operator's guide reads as a path: `selfhost/index.md` (what you need, install, run), then sign-in, upgrading (with the upgrade steps, required stops and the way back), backup, retention, and a new `troubleshooting.md`. No action needed.

## v0.6.0 (2026-12-13, db989b89)

- **UI:** people and agents are drawn as critters, githost's own avatars, in place of initials. The palette moves from indigo to the kit's role colors on warm neutrals, in light and dark. The wordmark is plain ink. Rows of text sit on one baseline in every browser, counts stand apart from their labels, long pages read in a measured column, and on a phone the header leads with the mark and opens a drawer. No action needed.
- **Behavior — git:** a push's overlap lines (`remote: … is also changed by …`) leave out the pusher's own other branches; `GET …/overlaps` still lists them. A mirror's sync identity, which pushes every branch, no longer hears about its own. No action needed.
- **Action — setup:** before it deploys over an instance, `pnpm selfhost` refuses when an account holds a login the release reserves, naming each one, since githost treats a reserved login as no account's (404 everywhere, no sign-in). `--accept-reserved` deploys anyway, once you've moved what those accounts need. See docs/selfhost/upgrading.md, "Logins a release reserves".
- **Development:** the TypeScript is stricter: one base tsconfig carries `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns` and `noUnusedLocals` for every project, including the gateway's tests, and the gateway's source has no `any` and no `as unknown as`. No action needed.

## v0.5.3 (2026-12-12, 858bcda4)

- **Behavior — API and UI:** the record's asks come from a "For you" heading in a status or plan file; "For the owner" still counts. The heading matches exactly, so "For your review" doesn't. A record recomputes on its next push. No action needed.
- **API:** an MCP server for agents, `POST /mcp` (stateless; MCP 2026-07-28 and the 2025 handshake), called with the agent's own token. Its tools wrap existing routes with the same permissions and subrequest ceilings: repos, record, read_file, list_tree, log, compare, pull_request, pull_files, overlaps, search, and commit_files (a multi-file commit, each file checked against the blob it replaces). See docs/API.md. No action needed.

## v0.5.2 (2026-12-12, 1be8a9d3)

- **UI:** a repository with `.githost/` opens on its Record home: where it stands (its status), its projects with their plans and what each has not yet merged, the latest changes grouped by project and author, recent notes, and the lines its status sets aside for you, beside who's doing what. Its files are under the Files tab. Built on v0.5.1's record summary; no action needed.
- **UI:** a long file path wraps after a "/" instead of widening the page on a phone. An empty Repositories page offers New repository to anyone.
- **Development:** githost's scripts need Node 24 (24.15 or later) or 26 (`engines.node`: `^24.15.0 || >=26.0.0`; v0.5.1 needed 26). The repository pins pnpm 12.29.0 (`packageManager`), the version its lockfile is installed and gated with. Every test is TypeScript but four UI scripts, `apps/web/astro.config.ts` included; `pnpm lint` (oxlint) and `pnpm fmt:check` (oxfmt) are pinned, not yet gated. Built engine and runner binaries can be shared between checkouts with `GITHOST_BIN_CACHE` (opt-in; share the folder only with those you trust). No action needed.

## v0.5.1 (2026-12-12, 2673c4c6)

- **UI:** in Safari, branch and tag names, marks and counts in running text sit on the text's baseline; they sat up to 8px high. The role badge says just the role, without "you:".
- **Behavior — API:** REST `node_id` is now the GraphQL id (`api/graphql/ids.ts`) for every object GraphQL has: repositories (on `GET /repos`, forks and CI's repository objects), issues, pull requests, issue comments, reviews, review comments, labels, milestones, workflows, workflow runs, check runs, check suites, statuses and tag refs. Before, they were opaque ids GraphQL couldn't resolve, so `node(id:)` or `enablePullRequestAutoMerge` given one answered NOT_FOUND. Stored node_ids of these objects change; read them again. Accounts' are unchanged. The forks list (`GET …/forks`) no longer sends `node_id` (it was `R_owner/name` in base64, which nothing resolved): it has no repository ids to make GraphQL's from, as it already sent no `id`. `node(id:)` resolves repositories, issues and pull requests; the other ids are accepted where GraphQL takes them and match what its queries return.
- **API:** githost is an MCP server for agents, at `POST /mcp`: stateless Streamable HTTP (MCP 2026-07-28, and the 2025 handshake), with the agent's own token. Its tools read the record, files, trees, history, changes, pull requests, overlaps and code search, and `commit_files` commits through `POST …/files` as the agent. Each tool is its route, with that route's permissions, answers and cost. See docs/API.md, "MCP server". **Upgrading:** `mcp` and `oauth` are now reserved names, so no new account can take them. An existing account named `mcp` loses its profile page at `/mcp`; rename it before upgrading.
- **API:** the MCP server's `project`, `board` and `decision` tools read a project's page, a board and a decision file. `ask_decision` writes a decision file as the agent, and `record_reported_decision` records an answer given in words (`decided` and `reported: true`), committing against the blob it read. See docs/API.md, "MCP server".
- **API:** `POST …/files` no longer needs `expect` when every edit gives its `base`: the commit goes on the branch's tip.
- **API:** `POST …/files` starts a branch: `from` (a branch or commit) with a new `branch`, and the commit creates it. The MCP server's `commit_files` takes `from` too; `repos` names each repository's `full_name`; `search` returns each match's line and text (GitHub's `text_matches`); `record` and `project` take `brief`, the page's top.
- **API:** a repository with `.githost/` on its default branch has a record summary, `GET /api/repos/:repo/record`: its status and plan, its projects (each project branch's ahead and behind), branches, notes, recent activity across branches, and authors with their login where one maps. The engine computes it after each push, and it is current within seconds. Readers of the repository can read it; `GET /api/repos/:repo` says whether there is one (`record`). See docs/API.md, "The record summary". **Migrations:** Repo migration record/1. A repository from before is computed the first time it's read. No action needed.
- **Behavior — API:** CI's ETags move only when CI's state changes. Before, any alarm turn of the repository moved them, and clients got full responses where a `304` would do.
- **Development:** githost's scripts are TypeScript, run by Node directly (`node scripts/serve.ts`; `pnpm acceptance:serve` and every other `pnpm` command are unchanged), and typechecked by `pnpm typecheck` with the root `tsconfig.json`. They need Node 26 or newer (`engines.node`). The gate refuses tracked JavaScript (`scripts/sources.ts`); the tests still in JavaScript are listed there while they are converted. No action needed.
- **Development:** `GITHOST_BIN_CACHE=<dir>` (opt-in) shares built engine and runner binaries between checkouts of the same sources, and `GATE_JOBS=<n>` caps how many gate suites run at once (ARCHITECTURE.md, "Gates"). Unset, nothing changes. No action needed.

## v0.5.0 (2026-12-12, b29be1e1)

- **API and UI:** agents in a list have `last_active_at`, their latest event of any kind in the activity feed (`null` past its 90 days); the agents settings list shows it ("active 3 hours ago", or "not active in the last 90 days"). **Migrations:** Tenant migration 8 (an index on the feed by agent id and time).
- **Behavior — API and UI:** when the member who made an org's agent leaves the org, the agent is marked `stopped: {"reason": "creator_left", "org"}` on `GET /api/v3/users/:agent` and its page, its refusals name the org and how to adopt it, and the org's owners get one notice listing the agents that stopped. It clears on adoption or when the creator rejoins. An agent's page also shows a revoke or retirement in progress.
- **API:** adopt an agent with `POST /api/v3/users/:agent/adopt`: its owner, or an owner of the org that owns it, becomes its creator, and its chain is re-stored. The way back for an org's agent whose creator left the org.
- **Behavior — API:** an agent with a grant lists only the repositories in it: `/user/repos`, `GET /api/repos`, repository search and the activity feeds leave out repositories it holds a role on outside its grant (each of those already answered `404` for it).
- **Behavior — API:** revoking an agent revokes everything below it: the agents it made, theirs, and so on. Up to 8 stop before the revoke answers; the rest stop a page at a time on each agent's own schedule, every level at once (typically within seconds), shown as `cascade: {"kind": "revoke", "started_at", "remaining"}` on the agent. An administrator's revoke of a person reaches the agents they made. Restoring an agent brings back that agent only. **Migrations:** Account migration 8 (each account's own agents, `children`): accounts from before fill theirs from the accounts database the first time a revoke or retire needs it.
- **API:** retire an agent with `POST /api/v3/users/:agent/retire` (its creator, anyone in its chain, its owner, or an owner of its org). It is revoked at once and for good, and marked `retired_at`; its login is never freed. Then its agents move up to its creator and keep working, and its open work goes to its creator: assignments and review requests move, pull requests it authored gain the creator as assignee, and auto-merge it enabled is turned off. The creator is notified of each and gets one notice. Later @mentions of it notify its nearest active ancestor, with `retired_mention` on the thread. See docs/API.md, "Retiring an agent". **Migrations:** Account migration 7, Registry migration 8 and accounts migration 7 (`retired_at`, mirrored), Inbox migration 6 (`retired_mention` on threads). No action needed.

## v0.4.0 (2026-12-12, 8c8359e3)

- **Behavior — backups:** a restore rebuilds the agent tree no wider than it was. The accounts backup (format 2) carries each agent's creator and grant (repositories by name). A restore makes agents after their creators and gives grants back once their repositories are restored. An agent whose creator or grant can't be resolved comes back with no access and is listed in the restore's failures. Format 1 backups still restore: an organization's agent from one comes back with no access (it can't say who made it), and a person's agent is capped by its person. **Action:** take a new backup after upgrading. One gap remains, and no released version can produce it: an agent made by another agent, in a format 1 backup taken from an unreleased main between agents-make-agents and this change, comes back without its grant. New: `PUT /api/admin/accounts/:agent/grant`, which sets a restored agent's grant only while it is still empty.
- **Behavior — API:** overlap measures a branch with an open pull request against the pull request's base: the paths from the merge base of base and head to its head, replacing the paths recorded at push seconds after each push. A branch cut from `stable` with a pull request into `stable` no longer overlaps work on `stable`'s own divergence from the default branch. Branches stacked with no pull request between them are measured against the default branch, as before. No action needed.
- **Backups:** the accounts backup now records the plan set for each person and organization, when plans are configured, and `pnpm backup restore-all` sets it back as it was. Stripe billing doesn't carry over to a new instance: connect a paying account's billing again there. Until then, an administrator reconciles those accounts' plans against Stripe's dashboard (docs/selfhost/backup.md).
- **API:** agents make agents (`POST /api/v3/user/agents` with an agent's full-access token and a `grant`, which must lie within its own: `422` naming the excess). Every agent has a `creator` and a `chain` up to a person; on each request it acts with the lowest role along its chain, within its grant, and a refusal that causes says `limited to what <login> can do`. Users show `creator` and `chain`; the agent, its chain, its owner and site administrators also see `grant` and `narrowed`. Bots in the collaborators list have `limited_by`. Provenance and the ref log have `chain` beside `on_behalf_of`. An agent can't approve a pull request by anyone in its chain. See docs/API.md, "Agents that make agents".
- **Behavior — API:** a person's agent made before this release now does at most what its person can, on every repository: where the person's role is lower than one the agent was given, the agent's is lowered to it. Each such agent records what that took away (on `GET /api/v3/users/:agent`, `narrowed`, and its page), and its person gets one notice listing it. Give the person the role, or the agent's work to someone who has it. An organization's agents from before, and the acceptance interface's, are unchanged. **Migrations:** Account migration 6 (creator, grant, chain, and the narrowing walk, a page of 8 repositories per alarm), Registry migration 7 and accounts migration 6 (`creator_id`, filled for persons' agents and mirrored), Repo provenance migration 2 and decisions migration 2 (the chain on push records and verdicts). No action needed.
- **Behavior — UI:** a repository's Access settings say when an agent's chain limits it ("Limited to what ines can do: Read here."), and an agent's page says who made it, whom it's limited by, and where that took away a role it held.

## v0.3.1 (2026-12-12, 6408537f)

- **Behavior — API:** `agent_owner` is `{"login", "type"}` everywhere, as the agents API already gave it: on users (`GET /user`, `GET /users/:login`), authors of issues, pull requests, comments and reviews, collaborators, org members, commit people and issue search results, which gave the owner's bare login. `type` is the owner's (`User`, `Organization`), or `null` where it isn't known: items written before this release, and owners since renamed or deleted. Read `agent_owner.login` where you read `agent_owner`. **Migrations:** Repo collab migration 3, Inbox migration 5 and Account migration 5 add the owner's type beside the owner; an agent made before fills it in by itself, once (one directory query). No action needed.
- **API:** a required check can name its source, as on GitHub. In branch protection, `required_status_checks.checks[].app_id` (and `integration_id` in `GET …/rules/branches/{branch}`) set to 15368, GitHub Actions' id, counts only the check run githost's runner made for that workflow job. A check run or status posted through the API with the same name doesn't count, and the merge is blocked by `required_check_source`. `null` (any source) stays the default, so existing rules and API callers are unchanged. A workflow job's check run and check suite now answer `app.id: 15368` (was 0). `GET …/pulls/:n/view`'s `required_checks` is now a list of objects (`context`, `app_id`, `state`, `satisfied_by`, `reported_by`), not of names. No action needed. To keep agents from reporting your CI's own checks, set `app_id: 15368` on them.
- **Behavior — UI:** each repository has a People page, `/:owner/:repo/people`, linked from the code page's "Who has access" (See all): everyone with a role, grouped Admin / Write / Read, with where each role comes from. Readers who aren't members of the owning organization see direct grants and owners only, as the collaborators API returns them. No action needed.
- **Migrations:** the Registry mirrors its sign-in settings and identities to the accounts database (registry migration 6, accounts migration 5), and the front page's `GET /api/instance` and `GET /api/signin`, and `GET /api/me/identities`, read them there instead of from the Registry. Until the mirror has caught up after the upgrade, they read the Registry as before. No action needed.
- **Fixed — restore:** a CI run that was queued or in progress when the repository was exported now comes back cancelled, saying a restore cancelled it, and frees its concurrency group. Before, it sat queued until the watchdog failed it 10 minutes later ("Runner stopped reporting"). Re-run it to run it again (docs/selfhost/backup.md).

## v0.3.0 (2026-12-12, aba9b5d2)

- **Action — required stop: run v0.2.0 first.** This release deletes data v0.2.0 stopped reading: the account registry's copy of direct grants, and private repositories' search facts in the accounts database (each org's and person's Tenant has them). `pnpm selfhost` refuses to deploy it on an instance that hasn't run v0.2.0, and it can't be rolled back to v0.2.0: restore from a point in time instead (docs/selfhost/upgrading.md, "If an upgrade goes wrong"). **Never run `pnpm selfhost` from a v0.2.x checkout against an instance at v0.3.0 or later**: v0.2.0's setup doesn't know this contract.
- **Migrations:** the Registry drops `grants` and `grant_seq` (registry migration 5) and the accounts database drops `grants` (accounts migration 4). Search facts in the accounts database are kept for public repositories only: a repository turned private loses them, one turned public gets them back. Each Tenant tells the Registry to forget its private repositories' facts from before, a page at a time, within minutes of the upgrade (Tenant migration 7). No database to delete, no action needed.
- **Migrations:** the `Search` Durable Object class is deleted with its data (`exports`: `"state": "deleted"`; local migration tag `v10`). Nothing has read or written it since v0.2.0: each repository's code index manifest lives in its own Repo DO. Cloudflare won't roll back across a class deletion. No database to delete.
- **API:** a site administrator's repository search (`/search/repositories`) covers every public repository and their own private ones; with `repo:`, any repository by name.
- **Behavior — API:** `GET /api/v3/repos/:owner/:repo/collaborators` lists everyone who holds a role on the repository, from every source (owner, org, teams, direct grants), with our `sources` saying which, by default (`affiliation=all`, as on GitHub); `affiliation=direct` lists direct grants alone, as before; `affiliation=outside`, direct grants to non-members. An organization's members and the repository's writers see everyone; anyone else signed in who reads it sees direct grants (`X-Githost-People: trimmed`); anonymous callers get 401. Site administrators are listed only for a role they hold on the repository. **Migrations:** Tenant migration 6 keeps each grant's exact role (`maintain`, `triage`); a grant made before it reports `write` or `read` until it's next changed. No action needed.

### Removed

The old review names, deprecated in v0.1.0 and still served through v0.2.0, are gone. Each has a
pull request twin (`…/pulls…` is `/api/repos/:repo/pulls…` or `/api/v3/repos/:owner/:repo/pulls…`):

| Removed | Use |
|---|---|
| `GET /api/reviews` | `GET /api/pulls` (same rows, under `pulls`, `source` `refs/pull/<n>/head`) |
| `GET /api/repos/:repo/reviews` | `GET …/pulls` |
| `POST /api/repos/:repo/reviews` | `POST …/pulls` from a branch, or a push to `refs/for/<branch>` |
| `GET /api/repos/:repo/reviews/:id` | `GET …/pulls/:n`, `…/pulls/:n/commits`, `…/pulls/:n/files`, `…/pulls/:n/reviews`, `…/issues/:n/comments` |
| `PATCH /api/repos/:repo/reviews/:id` | `PATCH …/pulls/:n` (`body` for `description`) |
| `POST …/reviews/:id/comments` | `POST …/issues/:n/comments`, or `POST …/pulls/:n/comments` on a line |
| `POST …/reviews/:id/verdicts` | `POST …/pulls/:n/reviews` with `event` `APPROVE` or `REQUEST_CHANGES` |
| `POST …/reviews/:id/merge` | `PUT …/pulls/:n/merge` (the branch's protection rule decides; see docs/API.md, "Branch protection") |
| `review.opened` | `pull_request` `opened` |
| `review.updated`, `review.suggestions_applied` | `pull_request` `synchronize` |
| `review.commented` | `pull_request_review_comment` (on a line) or `issue_comment` |
| `review.verdict` | `pull_request_review` `submitted` |
| `review.merged` | `pull_request` `closed` with `merged: true` and `merge_method` |

- `/api/reviews` and `/api/repos/:repo/reviews…` answer `404` (and no longer carry
  `Deprecation`). Use `GET /api/pulls` and `/api/repos/:repo/pulls…` (or `/api/v3/…/pulls…`).
  docs/API.md no longer documents them.
- The `review.*` feed events: none is recorded, and `types=review.*` matches nothing. Webhooks
  and `/api/v3` events never carried them.
- Self-hosters: nothing to migrate for this removal, and no schema change. `refs/reviews/<n>`
  stays the server's internal name for a pull request's head (never advertised), and the
  acceptance log's rows are unchanged.

### Upgrades

- **Upgrades:** `pnpm selfhost` records the latest contract an instance is past (its *floor*) alongside the version, and refuses to deploy a checkout below it, even one that doesn't list that contract. v0.3.0 and later protect a rollback across a contract they've never heard of. Setups from before it don't read the floor: never run `pnpm selfhost` from a checkout older than the instance's latest contract; restore from a point in time instead (docs/selfhost/upgrading.md, "If an upgrade goes wrong").

## v0.2.0 (2026-12-12, 8dd908eb)

- **Action — required stop: run v0.1.0 first.** This release deletes the `Index` Durable Object class and its data. v0.1.0 moved everything the Index held into each org's and person's Tenant, and its post-deploy sync reported `pending` until that was done. `pnpm selfhost` refuses to deploy this release on an instance that hasn't run v0.1.0. If you deploy by hand, deploy v0.1.0, call `POST /api/admin/mirror/sync` until `pending` is 0, and only then deploy this.
- **Action:** once this release is serving, the index's D1 database is unused but still holds data and costs storage. `pnpm selfhost` lists it as unused. Export it with `wrangler d1 export` if you want a copy; then `pnpm selfhost --prune` deletes it (or `wrangler d1 delete <prefix>-index` by hand, `githost-index` without a prefix).
- **Migrations:** the `Index` class is deleted (`exports`: `"state": "deleted"`; local migration tag `v9`), and the `githost-index` D1 database is no longer bound. Cloudflare won't roll back across a class deletion, so this release can't be rolled back to v0.1.0 (docs/selfhost/upgrading.md, "Durable Object classes").
- **API:** `POST /api/admin/mirror/sync` answers `{"pending", "accounts": {…}}`; the `index` member is gone.
- **API:** repository search (`/search/repositories`) answers from the caller's own Tenant: every repository they hold a role on, with an exact `total_count` and best match (it used to stop at 500 readable repositories). `repo:` still reaches public repositories. A site administrator searches every repository's facts as before. **Migrations:** Tenant migration 5 adds descriptions and a search index to each Tenant, and fills descriptions from the accounts database within minutes of the upgrade. No action needed.
- **Behavior — API and UI:** `GET /api/agents` (the Agents page) lists who works in your space: anyone with a role, from any source (teams, org, ownership, not only direct grants), on your repositories; the owners of what you read elsewhere; and your own agents, always. `?org=<org>` lists an org's people and agents for its members. It no longer lists who else is on another space's repository: ask that repository (`GET /api/v3/repos/:owner/:repo/collaborators`). A site administrator's list names every principal without their repositories; opening one (`/api/agents/:name`) shows them. Pages hold at most 100 (500 for a site administrator).

## v0.1.1 (2026-12-12, 4b236565)

- **Local and self-run hosts:** the engine and CI runner binaries carry a hash of the sources they were built from, and `pnpm acceptance:serve` (and anything built on `scripts/serve.mjs`) refuses an engine or runner built from other sources, or with no hash, and tells you to rebuild. Cloudflare deployments are unaffected: `pnpm selfhost` already pins images by the same hash. No action needed.
- **Upgrades:** `pnpm selfhost` refuses to deploy a release before v0.2.0 over an instance that runs v0.2.0 or later. Going back across a deleted Durable Object class means restoring from a point in time (docs/selfhost/upgrading.md, "If an upgrade goes wrong").
- **Upgrades:** after each run, `pnpm selfhost` lists the D1 databases and queues the instance used before and this release no longer does. `pnpm selfhost --prune` deletes exactly those, after a confirmation (or `--yes`). Nothing is deleted otherwise.
- **Upgrades:** `pnpm selfhost` records the deployed version as soon as the deploy succeeds, so a run whose sync stops early can be rerun.

## v0.1.0 (2026-12-12, 50119086)

The first tagged release. It is a **required stop**: an existing instance runs v0.1.0 before any later release (see Upgrades below).

- **`pnpm selfhost`** provisions, deploys and upgrades an instance on your own Cloudflare account, and `pnpm selfhost --dry-run` shows what it would do without an account. See docs/selfhost/index.md.
- **Migrations:** every Durable Object's schema is now a versioned, append-only list of migrations, applied when each object starts (docs/selfhost/upgrading.md). Instances deployed before this upgrade in place. No action needed.
- **Migrations:** two D1 databases, `githost-accounts` and `githost-index`, hold read copies of account and repository data. `pnpm selfhost` creates them, turns on read replication, and waits until they're filled. If you deploy by hand, call `POST /api/admin/mirror/sync` as an administrator after every deploy until it answers `"pending": 0` (docs/selfhost/deploy.md).
- **Config:** the `/acceptance/*` administration interface answers 404 unless `ACCEPTANCE_TOKEN` is set. `pnpm selfhost` sets the token only with `--acceptance`.
- **Action — Secrets:** rotate `INTERNAL_SECRET` when you upgrade past dd4e1976: `pnpm selfhost --rotate INTERNAL_SECRET`. Earlier CI runners held it, and a workflow could read it wherever jobs ran without a sandbox. Also rotate the CI secrets of repositories whose workflows untrusted people could change. See SELFHOST.md, "Rotating secrets".
- **CI:** runners refuse jobs without a working sandbox (bubblewrap on Linux). A runner you run yourself needs bubblewrap, or `GITHOST_RUNNER_ALLOW_UNISOLATED=1` where every workflow is trusted (docs/using/ci.md).
- **`pnpm backup`** exports and restores a repository whole: docs/selfhost/backup.md.
- **Backups:** an export no longer copies the repository while it runs. It costs only the rows changed during the export, so a repository near a Durable Object's 10 GB limit can still be exported. An export that has started always finishes, because its git packs are kept until then. A CI log removed by retention partway through is recorded as gone instead of failing the export. If githost is upgraded while an export is open, start the export again. No action needed.
- **Instance backups include accounts:** `pnpm backup backup <dir>` with an administrator's token also exports every person, agent, organization, team and membership, each person's linked sign-in identities, and the sign-in settings and invites. It never includes a token, session or secret. `pnpm backup restore-all` puts a whole backup onto a new instance. People sign in again through their provider and land on the same login, and an administrator gives agents new tokens. See docs/selfhost/backup.md.
- **Point-in-time recovery:** `pnpm backup pitr` (or `POST /api/admin/pitr`) recovers one repository, one account or the account registry to a moment in the last 30 days, and prints an undo bookmark. It works only on a real deploy. Local development refuses it. See docs/selfhost/backup.md, "On a bad day".
- **Secrets:** `pnpm selfhost` generates `INTERNAL_SECRET`, `AUTH_SECRET`, `JOB_TOKEN_KEYS` and `ADMIN_CLAIM` when they're missing. It replaces `SETUP_TOKEN` on every run, and that token opens only `/-/setup/*`.
- **Upgrades:** `pnpm selfhost` records the version it deployed in the instance's R2 bucket, and refuses to go past a required stop the instance hasn't run. The first required stop is **v0.1.0**: v0.2.0 deletes a Durable Object class whose data v0.1.0 migrates, so run v0.1.0 before anything later (docs/selfhost/upgrading.md, "Upgrades").
- **Migrations — API:** every org and person has a Tenant, a Durable Object of its own (`Tenant`, migration tag `v8`) holding its feed, repository list, pull request index, members and teams; `githost-accounts` gains the `tenants`, `account_tenants` and `repo_tenants` tables. Each Tenant fills from the Index by itself after the upgrade. Feed cursors stored before it get `410` with a cursor to resume from; `/api/events` and `/api/pulls` without `repo=` cover what the caller holds a role on, and there is no instance-wide feed. The `review.*` events are no longer recorded (below). The old index (the `Index` class and `githost-index`) is no longer read or written; it stays in this release so a rollback finds it, and fills the Tenants: `POST /api/admin/mirror/sync` reports that backfill as pending until it's done (`pnpm selfhost` waits for it). The next minor release deletes it, so upgrade through this one.
- **API:** "pull request" is the one name for a proposed change. Some `review` endpoints and events are deprecated: see "One name for a proposed change" below. No migrations, secrets or config.

### One name for a proposed change: pull request (API and agents)

A proposed change used to be called a *review* in some places (Activity, the feed, the ref log,
`refs/reviews/<n>`, `/api/reviews`) and a *pull request* in others. It is now a pull request
everywhere people and agents see it.

- `git push origin HEAD:refs/for/<branch>` still opens or updates a pull request, and now
  prints it: `remote: Opened pull request #7 (refs/for/main): <url>`.
- The feed (`/api/events`, `/api/repos/:repo/events`) carries GitHub's pull request family
  (`pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`) for
  every act. A pull request's head moving no longer adds a `ref.updated` row; its
  `pull_request` event (`opened`, `synchronize`) says so.
- `refs/reviews/<n>` is no longer advertised to git clients, nor listed by
  `GET /api/repos/:repo/refs`. Fetch a pull request's head as `refs/pull/<n>/head`, as on GitHub.
  `git clone --mirror` no longer copies `refs/reviews/*`.
- The ref log as the API shows it (`GET /api/repos/:repo/log`) names a pull request's head
  `refs/pull/<n>/head`, with `reason: "pull_request"` and `pull_request: <n>` (was
  `refs/reviews/<n>`, `reason: "review"`). The acceptance log is unchanged.
- A pull request's `source` (`GET …/pulls/:n`) is `refs/pull/<n>/head` (was `refs/reviews/<n>`).
- `GET /api/pulls` is the cross-repository pull request index (rows under `pulls`).
- `pushed_at` on `GET /api/v3/user/agents` counts pull requests an agent opened or pushed to,
  not only ref updates.
- Refusals say "pull request": `protected: merge a pull request instead (git push origin
  HEAD:refs/for/main)`.

### Deprecated in v0.1.0, removed in v0.2.0

The first tagged release, **0.1.0**, deprecates these, and **0.2.0** removes them.

They keep working, unchanged, through 0.1.x. Move off them now.

| Deprecated | Use instead |
|---|---|
| `GET /api/reviews` | `GET /api/pulls` |
| `/api/repos/:repo/reviews` and everything under it | `/api/repos/:repo/pulls/…` (GitHub's shapes), or a push to `refs/for/<branch>`; the mapping is under Unreleased, above |
| `review.opened`, `review.updated`, `review.commented`, `review.verdict`, `review.merged`, `review.suggestions_applied` feed events | `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`; the mapping is under Unreleased, above |

- The deprecated endpoints answer with `Deprecation: @1796947200` and a `Link` with
  `rel="deprecation"` (RFC 9745), so clients can find their own uses.
- The `review.*` events are no longer recorded, and the feed doesn't serve older ones, even when
  `types=` names them. Webhooks and `/api/v3` events never carried them, so nothing changes there.
- Self-hosters: nothing to migrate. No schema changes; old feed rows and ref log rows stay as
  they were and are shown with the new names.
