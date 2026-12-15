---
title: Repositories API
description: "Creating and administering repositories, branch protection, roles, and reading refs, the ref log, history and content."
order: 9
---

# Repositories API

## Repositories

### `GET /api/repos?after=<name>&limit=500`
Repositories the caller holds a role on, by name:
`[{"name", "role": "reader"|"writer"|"admin", "defaultBranch": string|null, "createdAt",
"updatedAt": number|null, "lastPush": {"agent", "ref", "at"}|null, "refs", "openReviews"}]`.
`refs` doesn't count pull request heads; `openReviews` counts pull requests open or approved
(the field keeps its old name). Repositories you hold a role on, across your orgs; site
administrators and the administrator token get the built-in `acceptance` org's. Every repository
on the instance is `GET /api/admin/repos`.

Pages hold at most 500 (`limit` lowers it). A full page carries `Link: <…?after=<name>>;
rel="next"`; follow it for the rest. (Every cross-repository view in this API is served from
one index, fed by events (see "Consistency" under the feed), so its cost doesn't grow with the number of repositories. `/api/*` and the UI
enforce the per-invocation subrequest budget in every mode; responses carry
`x-githost-subrequests`, and UI pages also `x-githost-web-subrequests`, the web Worker's own.)

### `POST /api/repos` (admins anywhere; users under their own login; org owners in the org)
`{"name", "owner"?: login (default "acceptance"), "visibility"?: "private"|"public",
"writers"?: [name | {"name", "refs"?: [pattern], "paths"?: [path]}], "readers"?: [name], "collaborators"?:
[{"login", "role", "refs"?, "paths"?}], "protected"?: [pattern]}` → `201 {"name", "full_name",
"owner", "id", "visibility", "url"}`. With the default owner it is the same as
`POST /acceptance/repos`, plus ref scoping and protection. Its grants are added at once, so
they may name only agents the creator or the owner owns (a site admin: also agents with no owner);
anyone else is 422, to be invited once the repository exists (see "Repository invitations"). A
site admin's repository in `acceptance` is the acceptance endpoint's, and its grants are direct.

### `GET /api/repos/:repo`
`{"name", "full_name", "owner", "id", "visibility", "url", "role", "permission", "permissions",
"defaultBranch", "createdAt", "protected": [pattern], "description": string|null, "grants": [{"name", "kind", "role",
"permission", "refs": [pattern]|null, "paths": [path]|null}], "teams": [{"slug", "role"}], "record": bool}`

`grants` and `teams` are `null` when they're hidden from you: you're reading the repository only
because it's public (signed in or not), so you see its owner and not who else has access. `[]`
means no one. `teams` is also `null` to someone in the repository who isn't a member of the
owning organization, a writer or a site administrator, as the collaborators list trims it.
Each lists the first 500 (by login, by slug); past them the answer adds `"grantsMore": true` or
`"teamsMore": true`, and `GET /api/v3/repos/:owner/:repo/collaborators?affiliation=direct` and
`…/teams` page through every one.

`record` is true once githost has read the repository's projects, statuses and plans from a
branch: after its first push (see "Projects, statuses and plans" in [the Projects API](projects.md)).

### `PATCH /api/repos/:repo` (repository admins)
`{"visibility": "private"|"public"}`. Anyone, even without credentials, reads a public
repository (git and API); only grants write. Acceptance repositories stay private.

### `DELETE /api/repos/:repo` (repository admins; tokens need `administration: write`)
`204`. The repository answers 404 at once and its name is free; one made later under the same
name starts empty. Everything stored under its id (packs, release assets, import uploads, search
segments, CI logs and artifacts) is deleted after the usual 15-minute grace, so a fetch in
progress finishes; up to 1000 objects per alarm run. In a fork network its packs are released
to the network instead: those a fork still lists stay, and the forks keep working. Acceptance repositories can't be deleted (`422`). If the repository's events haven't all been sent yet (the queue refused them), the answer is `503` with `Retry-After`, and nothing is deleted.

### `PUT /api/repos/:repo/teams/:slug` (repository admins; org repositories)
`{"role"}` grants a team of the owning org a role; `DELETE` removes it. `404` if the org has no
such team.

`permission` is the caller's role in the five-role model (`read`, `triage`, `write`,
`maintain`, `admin`); `role` is the same mapped onto the older three names (read and triage
are `reader`, write and maintain `writer`). `permissions` is the same as GitHub's object,
`{pull, triage, push, maintain, admin}`, each true at and below the caller's role.

### `PUT /api/repos/:repo/grants/:name` (repository admins)
`{"role": "read"|"triage"|"write"|"maintain"|"admin" (or "reader"|"writer"), "refs"?: [pattern]|null, "paths"?: [path]|null}` → `200 grant` when added
at once, or `201 {"name", "invitation"}` when invited, by the same rule as the PUT collaborator
of `/api/v3` (see "Repository invitations"). `DELETE` removes it (`204`).

### `PUT /api/repos/:repo/protected` (maintainers and admins)
`{"patterns": [pattern]}` → `200 {"patterns"}`. Default: none. Each pattern has a branch
protection rule (below). A pattern that was never configured has the **migrated rule**, which is
today's behaviour: a pull request, 1 approval of the current head, stale approvals dismissed,
the merger one of the approvers, admins included. Replacing the list drops the rules of the
patterns it leaves out, and keeps the rest. A repository has at most 100 protected patterns:
more is `422` (here, in `POST /api/repos`' `protected`, and when a rule adds a pattern).

### Export and restore: `/api/repos/:repo/export`, `/api/repos/:repo/restore` (repository admins)
A whole repository, out and back in bounded pieces. `pnpm backup` drives these, and [Backups](../selfhost/backup.md) describes the format and what a restore keeps.
- `POST …/export` → `201` manifest: `{format, id, repo, exported_at, migrations, r2_layout, tables: [{name, columns, rows}], packs: [{key, r2, bytes, objects}], prefixes, not_exported}`. The repository's tables are snapshotted in one transaction, and the snapshot is kept for a day.
- `GET …/export/:id/tables/:table?after=<n>` → `{columns, rows, next}`, at most 4 MiB of rows. Pass `next` as `after` until it's `null`.
- `GET …/export/:id/objects?prefix=<i>&cursor=` → `{objects: [{path, size}], cursor}`, the R2 objects under `prefixes[i]`, 1,000 at a time.
- `GET …/export/:id/object?path=<path>` → the bytes of a pack (`packs/{key}/…`) or an object.
- `DELETE …/export/:id` → `204`.
- `POST …/restore` `{manifest}` → `201 {id}`. The repository must be empty. An export from a newer githost answers `422`.
- `POST …/restore/:id/tables/:table` `{columns, rows}` → `{staged}`, at most 8 MiB per request.
- `PUT …/restore/:id/object?path=` with the bytes (at most 64 MiB), or in parts: `POST …/restore/:id/uploads?path=` → `{upload, partSize}`, then `PUT …/uploads/:upload/parts/:n?path=` → `{partNumber, etag}`, then `POST …/uploads/:upload/complete?path=` `{parts}`.
- `POST …/restore/:id/commit` → `{rows}`. Replaces the repository's tables with the export's in one transaction.

### Imports: `/api/repos/:repo/imports` (writers)
A repository's history can arrive as an import: a git bundle (v2 or v3) or a pack of any size,
uploaded in parts, then checked and applied like a push. The ref
updates go through the same rules, compare-and-swap and ref log as a push, credited to the caller.
[Imports](../using/repositories.md#imports) shows it end to end with `curl`.
- `POST …/imports` → `201 {id, partSize, direct}`. `partSize` is 64 MiB. `direct` is true when
  parts can go straight to storage. A repository has at most 4 imports open at once; a fifth is
  `409`. An import stays open until it completes, or for a day.
- `GET …/imports/:id/parts/:n`, when `direct` → `{partNumber, method, url, expires}`: `PUT` the
  part's bytes to `url`, with no credentials, before `expires` (an hour). The response's `ETag`
  header is the part's `etag`. Without `direct`, `404`.
- `PUT …/imports/:id/parts/:n` with the bytes → `{partNumber, etag}`, through githost. This
  always works. `n` is 1 to 10,000; every part but the last is exactly `partSize`.
- `POST …/imports/:id/complete` `{parts: [{partNumber, etag}], updates?: [{ref, old?, new}]}` →
  `{results: [{ref, old, new, error}]}`: `200` when every update applied, `409` when any was
  refused (each refusal says why: a pattern your grant doesn't cover, a protected branch, a stale
  `old`, a branch pointing at something other than a commit). Without `updates`, a bundle's own
  refs are the updates, and `old` defaults to the ref's current value. Imports update refs directly:
  for review, push to `refs/for/*` instead. A pack the engine rejects (missing objects, say) is
  `422 import rejected: …`, and nothing is kept. One import updates at most 5,000 refs, as one
  push does, and complete's body is at most 2 MiB: past either it's `413`.

Each request makes a fixed number of subrequests, whatever the size; completing makes about 7.
An upload never completed expires with R2's lifecycle rule for `tmp/`
([Deploying](../selfhost/deploy.md)).

### Kept tips (`…/archived-refs`)
Every tip a force push or a deletion replaces is kept for 90 days, hidden from git and the ref
lists, and anyone who can push the branch can put it back: [Kept tips](archived-refs.md).

### Branch protection (GitHub's shapes; under `/api/repos/:repo` and `/api/v3/repos/:owner/:name`)
- `GET|PUT|DELETE …/branches/{branch}/protection` (maintainers and admins). `{branch}` may be
  a branch or a pattern (`release/*`, URL-encoded or not). GET returns the rule written for
  that exact pattern, else the one that applies to the branch, else `404 Branch not protected`.
  PUT takes GitHub's body: `required_pull_request_reviews` (`required_approving_review_count`
  0–6, `dismiss_stale_reviews`, `require_last_push_approval`, `require_code_owner_reviews`,
  `bypass_pull_request_allowances.users|teams|apps`, and ours, `require_merger_approval`),
  `required_status_checks` (`strict`, `contexts` and/or `checks: [{context, app_id}]`),
  `enforce_admins`, `required_linear_history`, `allow_force_pushes`, `allow_deletions`,
  `lock_branch`, `required_conversation_resolution`. An absent field means null or false.
  Non-empty `restrictions` and `dismissal_restrictions` are refused with 422; use ref-scoped
  grants instead. `bypass_pull_request_allowances.teams` names teams of the organization that
  owns the repository, by slug: each is kept by the organization's id for it, so a team deleted
  and made again under its name isn't on the list, and an unknown slug (or teams on a repository
  no organization owns) is 422. Membership is read when the rule is checked. A merge through
  `/api/repos` asks the organization fresh, so whoever leaves the team stops bypassing there at
  once; a push or a call to `/api/v3` sees it within a minute, as it sees every change to a grant. The response lists them as
  `{id, slug, name, html_url}`. PUT adds the pattern to `protected`; DELETE removes it (`204`). The response
  is GitHub's protection object plus `pattern`, `migrated`, `updated_by` and `updated_at`.
  Each change emits `branch_protection_rule.created|edited|deleted`.
- `GET …/rules/branches/{branch}` (anyone who can read): the rules that apply to a branch, as
  GitHub's rule objects (`pull_request`, `required_status_checks`, `non_fast_forward`,
  `deletion`, `required_linear_history`, `update` for a locked branch), each with its
  `pattern` and `ruleset_id`; `[]` if unprotected. Ask this before pushing.
- `GET /api/v3/repos/{owner}/{repo}/rulesets` and `…/rulesets/{id}` (anyone who can read):
  each protected pattern's rule as GitHub's repository ruleset, always `active`, targeting
  `refs/heads/<pattern>`, with the rule objects above (the list leaves out `conditions` and
  `rules`, as GitHub's does). Its id is stable for the pattern. `bypass_actors` (for those who
  may change the rule) lists the bypass teams and, where admins aren't enforced, the admin role;
  bypass users aren't ruleset actors on GitHub, so they stay in the `pull_request` rule. Rulesets
  are read-only here: a rule is written through `PUT …/branches/{branch}/protection`, which takes
  the same settings, `merge_queue` included.
- **A required check's source** is GitHub's `app_id` on `checks` (`integration_id` in the
  `required_status_checks` rule of `GET …/rules/branches/{branch}`). `15368`, GitHub Actions'
  id, means githost's runner: only the check run githost's runner made for a workflow job of
  that name counts. Its `app.id` is 15368, it carries the job's run, and only the runner can
  change it. A check run or commit status posted through the API is *reported*: it is shown,
  with who posted it, and doesn't count. That includes a check run a workflow step posts with
  its `GITHUB_TOKEN`. `null` (or absent, or -1, or a name in the legacy `contexts` list) means
  any source, which was the only behavior before 15368, and is still the default for API
  callers. Any other id is refused with 422: githost has no other apps. To require one agent's
  report, name a context only that agent posts. When only a report exists for a context whose
  rule wants 15368, the merge is blocked by `required_check_source`, whose hint names the
  context and its reporter. The merge queue applies the same rule to a group's checks. Use
  15368 for a check your workflow runs (`gate.yml`'s `gate`), so that nobody can post it.
- The most specific matching pattern wins: no wildcards first, then more literal characters.
- **Merges** (`PUT …/pulls/:n/merge`) follow the
  rule: approvals of the current head (or of any revision, when `dismiss_stale_reviews` is off;
  the last pusher's own approval doesn't count with `require_last_push_approval`), no
  outstanding change requests, every review conversation resolved when
  `required_conversation_resolution` (any revision, outdated threads too), required checks passing at the head, the head containing the
  base's tip when `strict`, and no
  `lock_branch`. `bypass_pull_request_allowances` users, and members of its teams, skip the
  review requirements (and may push directly);
  repository admins skip everything (except lock, draft and conflicts) when `enforce_admins` is
  off. A refused merge is `405` with `merge_blockers`. `GET …/pulls/:n` shows the same as
  `merge_blockers: [{rule, reason, hint, scope: "pull"|"you"}]` (scope `you`: only the caller is
  blocked) and `mergeable_state`: `draft`, `dirty` (conflicts), `blocked`,
  `behind` (strict, head lacks the base tip), `unstable` (non-required checks failing),
  `clean` or `unknown`.
- **Pushes** to a ref under a rule: refused if it requires pull requests, unless the pusher is
  in its bypass list (or an admin with `enforce_admins` off); deletions need
  `allow_deletions`, for everyone (admins and bypass actors included, as on GitHub); `lock_branch` refuses everything; force pushes need `allow_force_pushes`;
  `required_linear_history` refuses merge commits. Bypass never widens a token's or an
  agent's ref scope. A bypass push is logged with `reason: "bypass"` in
  `GET /api/repos/:repo/log`. A rule without `required_pull_request_reviews` allows direct
  pushes.

**Ref patterns** match full ref names. `*` matches within one path component, `**` across
components: `refs/heads/agents/alice/**`, `refs/heads/main`, `refs/tags/v*`. A short pattern
without `refs/` is taken as a branch: `main` = `refs/heads/main`.

### Roles and scoping

Every repository endpoint and git itself ask one function, `can(subject, repo, action, ref?)`,
with one table of what each action needs: roles are
`read < triage < write < maintain < admin`, and today's grants map `reader` to `read` and
`writer` to `write`. What each old role allows:

- **Outsider** (no grant): every repo endpoint answers 404; git answers 403/404.
- **Reader**: reads everything in the repo; can comment on pull requests; cannot push,
  approve or request changes.
- **Writer**: also pushes. A writer grant with `refs` may only create, update or delete refs
  matching one of its patterns; refs outside are refused per ref (`[remote rejected] … (not
  permitted)`). Any writer may open pull requests (`refs/for/*`) against any branch.
- **Protected refs** (matching a `protected` pattern) are refused to every direct push,
  including admins'; they change only by merging a pull request, unless their branch protection
  rule says otherwise (bypass list, no pull request required; see "Branch protection").
- **Approvals and merges**: a writer whose patterns permit the pull request's base, or an
  admin (or admin user), other than the pull request's author.

## Refs, log, history and content

### `GET /api/repos/:repo/refs`
`[{"name", "oid", "peeled": string|null, "protected": bool, "viewerCanPush": bool, "pull"?: number}]`: branches,
tags and other refs. Pull request heads aren't listed (git fetches them as `refs/pull/<n>/head`;
`GET …/pulls` lists the pull requests), but a branch whose tip is a pull request's head (open,
closed or merged) carries that pull request's `pull` number (the newest, if several). `viewerCanPush` is whether a direct push by the caller to that ref would be
accepted (`can(contents:write, ref)`: role, ref scope and protection); false on protected refs
even for admins.

### `GET /api/repos/:repo/log?limit=50&before=<seq>`
The attributed ref-update log, newest first:
`[{"seq", "agent", "kind": "agent"|"user"|"admin", "ref", "old", "new", "at",
"reason": "push"|"merge"|"pull_request"|"suggestion"|"release"|"fork"|"bypass", "pull_request"?}]`.
`agent` is the authenticated principal that made the update (for merges, the approver who
merged), whatever the commits claim. A pull request's head moving (opened, or a new revision)
is `reason: "pull_request"` with `ref` `refs/pull/<n>/head` and `pull_request` its number
(before 0.1.0 these rows said `refs/reviews/<n>` and `review`; the acceptance log still records
the internal ref unchanged). Page with
`before=<smallest seq seen>`.

### `GET /api/repos/:repo/commits?ref=<ref|oid>&limit=50&after=<oid>`
Commit history from `ref` (default: the default branch), first-parent-agnostic, newest first
by commit time. `after` continues a page from the last oid returned (exclusive).
`[{"oid", "parents": [oid], "author": {"name", "email", "at"}, "committer": {…},
"message", "pushedBy": {"agent", "at", "seq"}|null}]`. `pushedBy` is the push or merge that
brought the commit into the repository, recorded for every commit in each accepted pack, not
only the tips. `seq` is that push's entry in the ref log, or null for a push that opened a
review. `pushedBy.at` is when the host recorded the push: a history
pushed at once shares it, so it says nothing about when the commit was made, which is the
committer date (what the code pages show). Commits from before this was recorded fall back to the first ref update to them. A
request reads at most 100,000 commits (what `after` skips included) in at most 10 s: past
either it answers 422 `{"error": "Timeout: listing this page of history took too long to compute
(…). Start nearer: …", "cap": "time"|"commits", "commitsTraversed", "ms"}`. Page from an older
`ref` (a commit id) instead of paging very deep with `after`.

### `GET /api/repos/:repo/commits?ref=<ref|oid>&path=<path>&limit=50&cursor=<cursor>`
History of a file or directory: the same commit objects, newest first, listing a commit when
`path`'s entry differs from every parent's (git's default history simplification: when it
matches a parent, only that parent's line is followed, as `git log -- <path>`). Renames aren't
followed. Each request walks at most 20,000 commits. When there is more, the response has a
`Link: <…&cursor=…>; rel="next"` header: follow it. A page can be short, or even empty, and
still have a next link, when the walk stopped at the cap before filling it.

### `GET /api/repos/:repo/commits/:oid`
The commit, plus `"files": [diff file]` against its first parent (root commits: against the
empty tree, at most 300 files, through the diff budget below), `"stats": {"additions",
"deletions", "total", "partial"}`, `"filesTruncated": bool`, `"totalFiles"`. The stats sum the
files listed; `partial` is true when that isn't every file (past 300, or a file not read).

### `GET /api/repos/:repo/compare?base=<ref|oid>&head=<ref|oid>&page=1&per_page=250&path=<file>`
`{"base", "head", "baseRef", "headRef", "mergeBase": oid|null, "status": "identical"|"ahead"|
"behind"|"diverged", "aheadBy", "behindBy", "countsCapped": bool, "totalCommits", "page",
"perPage", "commits": [commit], "files": [diff file]|null, "filesTruncated": bool,
"totalFiles", "totalFilesCapped": bool, "stats": {"additions", "deletions", "partial"}}`.
`commits` are the commits in `head` not in `base`, oldest first, one page of at most 250 (as
GitHub). `files` are the changes from the merge base to `head`, sorted by path: at most 300, on
page 1 only (`null` on later pages), through the diff budget below. `totalFiles` counts the
change up to 3,000 files (`totalFilesCapped` past that). `stats` sums the files listed
(`partial` when that isn't all of them). With `path`, `files` is that one file alone, its patch
under the one-file budget: what a page's "Load diff" asks for. `aheadBy` and `behindBy` stop counting at
100,000 (`countsCapped`). The walks behind a compare (merge base, both counts) read at most
300,000 commits in at most 10 s: past either, 422 `{"error": "Timeout: comparing <base>...<head>
took too long to compute (…). Compare commits closer together, …", "cap", "commitsTraversed",
"ms"}` (the v3 compare answers the same message as a 422).

**Diff file**: `{"path", "oldPath": string|null, "status": "added"|"modified"|"deleted"|
"renamed"|"copied", "additions", "deletions", "changes", "binary": bool, "patch": string|null,
"sha": blob oid, "lines": number|null, "omitted": null|"budget"|"large"|"binary"|"generated"}`.
`patch` is a unified diff (hunks only, no headers), or `null` with `omitted` saying why.
Pull requests (collab) carry the same shape.

**The diff budget**, one rule for compare, a commit and a pull request's files: every listed file
has its header (path, status, counts); patches come inline for the first files until about 50
files, 3,000 changed lines or 2 MiB of patch in the response, after which each file's is left
out (`"budget"`). A file past 500 changed lines, or with a side past 4 MiB (sized from its object
header, never loaded), is left out on its own (`"large"`), as are binary files (`"binary"`) and
lockfiles (`"generated"`: Cargo.lock, pnpm-lock.yaml, package-lock.json, yarn.lock, go.sum and
the like). A response reads at most 64 MiB of blobs: past that, and for a side past 4 MiB,
`additions`, `deletions`, `changes` and `lines` are `null` (the v3 and pulls APIs say 0).
`lines` is additions plus deletions. Ask for one left-out file with compare's `path`: up to
20,000 changed lines and 1 MiB of patch.

**Highlighting** (`hl=1` on this compare; not on the v3 compare): a diff file may also carry
`"hl": [line | null]`, one entry per line of `patch` (split on `\n`, without the final empty
line), where `line` is `[[class, text], …]`: `class` is one of the highlighter's token classes
(`t-c` comment, `t-s` string, `t-k` keyword, `t-n` number or constant, `t-f` function, `t-t`
type, `t-g` tag, `t-a` attribute, `t-v` variable, `t-p` punctuation, `t-d`/`t-i` diff, `t-h`
heading) or `""` for plain, and the texts concatenate to the line without its `+`, `-` or ` `
marker. Hunk headers, `\ No newline` lines, and lines whose side wasn't highlighted are `null`;
a file with no highlighted line has no `hl`. The tokens are data, not HTML: render the text
escaped. Only a file whose patch is inline under the diff budget is highlighted, when its blob
is at most 128 KiB and in a known language; a compare highlights at most 512 KiB of blobs not
already cached (cached blobs are free), and the rest stay plain. Line numbers come from `patch`, never from `hl`.

### `GET /api/repos/:repo/blame?ref=<ref|oid>&path=<file>&ranges=<a-b,c-d>`
Who last changed each line of `path` at `ref`: `{"ref", "commit", "path", "lines",
"ranges": [{"start", "lines", "commit", "origStart", "origPath"}], "commits": {oid: commit},
"cached": bool, "stats": {"commitsTraversed", "blobsDiffed", "ms"}}`. Every line (or every
line of `ranges`, 1-based and inclusive) is in exactly one range. `origStart` and `origPath`
are where the lines were in `commit`, following renames. Each commit appears once in
`commits`. Results are cached by (commit, path, ranges), so a repeat costs nothing in the
engine. Each commit carries `account`: `{"login", "type": "User"|"Bot"}` where its author email
is this host's noreply address for an account, else null (a claim, as on GitHub; who pushed is
the verified fact). 404 if `path` isn't a file at `ref`. Blame is capped, as GitHub times blame
out: past 10 s or 50,000 commits of history it stops and answers 422 `{"error": "Timeout: blame
of <path> took too long to compute (<which cap>). Narrow it: …", "cap": "time"|"commits",
"commitsTraversed", "ms"}`. A range of lines (`ranges`) or an older starting commit (`ref`)
walks less.

### `GET /api/repos/:repo/tags?page=1&per_page=30`
A page of tags (at most 100), newest commit first (by the peeled commit's time, then name):
`{"total", "page", "perPage", "tags": [{"name", "oid", "author": {"name", "email", "at"},
"committedAt", "release"}]}`. `oid` is the tag's commit (annotated tags peeled). `release` is the
tag's published release, `{"id", "name", "prerelease"}`, else null. `Link: …; rel="next"` while
there are more. Fixed cost: Repo state, one engine call, one Repo query for the page's releases.

### `GET /api/repos/:repo/branches?page=1&per_page=30`
A page of branches (at most 100), the default first, then by tip commit time, newest first:
`{"default", "total", "page", "perPage", "branches": [{"name", "oid", "default", "protected",
"author": {"name", "email", "at"}, "committedAt", "account", "ahead", "behind", "countsCapped",
"aheadCapped", "behindCapped", "pull"}]}`. `ahead` and `behind` count commits against the
default branch's tip (null without a default); each count stops at 1000, `countsCapped` says
one did, and `aheadCapped` and `behindCapped` say which. `protected` says pushes to it need
review. `account` is as in blame. `pull` is the open pull request from the branch,
`{"number", "title", "state", "draft"}`, among the 100 most recently updated open ones, else
null. `Link: <…?page=n+1&per_page=…>; rel="next"` while there are more. A fixed cost whatever the
number of branches: Repo state, one engine call, one Repo query for open pull requests, and one
directory lookup when an author email is a noreply address. A repository has at most 100 000
branches listed.

### `GET /api/repos/:repo/readme?ref=<ref|oid>&path=<dir|file>`
The README of `path` (default the root), rendered: `{"ref", "commit", "path", "name", "oid",
"size", "markup": "markdown"|"text", "html", "truncated"}`. The pick follows GitHub: `README.md`
(any case, any Markdown extension) first, then `README`, `README.txt` and other `README.*`,
which render as `<pre>` text. Markdown is CommonMark with tables, strikethrough, task lists and
footnotes, sanitized (no scripts, styles, event handlers or unknown schemes). Heading ids and
`#fragment` links carry GitHub's `user-content-` prefix. Relative links point at this host's
pages at `ref` (`/r/<repo>/blob?…` for files, `/r/<repo>/tree?…` for directories) and relative
images at `raw`. Source past 512 KiB is cut (`truncated: true`). 404 `README not found` when the
directory has none. `path` may also name a Markdown file (`.md`, `.markdown`, `.mdown`, `.mkdn`,
`.mkd`, any case), which renders the same way, its relative links resolved from its own directory:
how a file page shows Markdown. Any other file is a 422. (The v3 `readme` stays directory-only, as
on GitHub.)

### `GET /api/repos/:repo/archive/<ref>.tar.gz` and `…/archive/<ref>.zip`
The tree at `ref` as an archive, every path under `<repo>-<ref>/` (a commit id is shortened
to 7 hex; a ref with `/` in it is written `%2F`). `content-disposition: attachment`. The engine
builds it once per (tree, prefix) and stores it in R2 for at least 12 hours.
`x-githost-archive-cached: true` says this one was reused.

### `GET /api/repos/:repo/tree?ref=<ref|oid>&path=<dir>&recursive=0|1&limit=<n>`
`{"ref", "commit": oid, "path", "entries": [{"name", "path", "type": "tree"|"blob"|"commit",
"mode": "100644"|"100755"|"120000"|"040000"|"160000", "oid", "size": number|null}],
"truncated": bool, "total": number|null}`.
`path` defaults to the root. With `recursive=1`, every entry below `path` (directories and
files, `path` relative to the repo root). 404 if the path isn't a directory. At most `limit`
entries (default and most 10,000); past it `truncated` is true. `total` is the directory's
entry count, or null when a recursive listing was truncated (it stops walking at the limit).
The 10,000 cap is a Worker memory bound: a recursive listing at 100,000 entries measured
+62 MB of Worker memory. GitHub-shaped clients use v3 `git/trees`, which truncates at 100,000
entries as GitHub does; past that, clone.

### `GET /api/repos/:repo/tree/commits?ref=<ref|oid>&path=<dir>&name=<entry>…`
Each entry's last commit, for a directory listing: `{"ref", "commit": oid, "entries": {name:
oid}, "commits": {oid: commit}, "latest": oid|null, "complete": bool, "before": ms|null}`.
`latest` is the first of them the walk reached: the directory's latest change, in history order. Each commit is shaped as
in `/commits` (with `pushedBy` and `provenance`) and given once however many entries name it.
`name` (repeatable) limits the answer to those entries, such as a page of a long listing;
without it, the directory's first 1,000. An entry's last commit is the one `git log -1 --
<path>/<name>` names: through a merge, history follows the parent whose entry the merge kept.
One walk answers every entry, newest commit first, and reads at most 5,000 commits. When the
walk stops there, `complete` is false and the entries it didn't reach are absent from `entries`.
Each of those last changed before `before`, so the page can say "older than" that date instead
of leaving a blank.

### `GET /api/repos/:repo/blob?ref=<ref|oid>&path=<file>`
`{"path", "oid", "size", "binary": bool, "content": string|null, "encoding": "utf-8"|"base64"}`
(content `null` above 1 MB).
### `GET /api/repos/:repo/raw?ref=<ref|oid>&path=<file>`
The file's bytes, `etag` = blob oid. Images (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`,
`.ico`) carry their image type, so a README's images render; everything else is
`application/octet-stream`. Always `x-content-type-options: nosniff`, a sandboxing
`content-security-policy` (nothing raw runs) and `cross-origin-resource-policy: same-origin`
(other sites can't embed private files through a viewer's cookie).

### `GET /api/repos/:repo/highlight?ref=<ref|oid>&path=<file>`
`{"ref", "path", "oid", "language": string|null, "lines": [html]|null}`: the file syntax
highlighted by the engine, one HTML string per line (`\n`-split; a final newline adds no line).
Text is HTML-escaped; tokens are `<span class="t-K">` with K one of `c` comment, `s` string,
`k` keyword, `n` number/constant, `f` function/entity, `t` type, `g` tag, `a` attribute,
`v` variable, `p` punctuation, `d`/`i` diff deletion/insertion, `h` heading. `lines` is null
for binary files, files over 128 KiB, and languages without a grammar. Cached by blob.

`tree?recursive=1` plus `raw` is the cheap way to get one file or one subtree without cloning.

`ref` accepts a full ref name (`refs/heads/main`), a short branch or tag name (`main`,
`v1.0`), a 40-hex commit id, or an abbreviated id that a ref points to. Unknown refs are 404.
Expressions such as `main~1` aren't resolved.

Each of these requests makes at most 7 subrequests: authorize() (three Durable Object calls in
parallel: the caller's account, the Repo DO's policy, the owner's account), the Repo DO's state,
one engine call, the Repo DO again for `pushedBy` where commits are listed, and one R2 get for
archives (two engine calls and two gets if a stored archive expired: 9).
