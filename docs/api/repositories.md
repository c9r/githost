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

### Who has access
A role, with limits on the branches (`refs`) and folders (`paths`) its pushes may change, is given
and taken with `PUT` and `DELETE /api/v3/repos/:owner/:repo/collaborators/:username`
([GitHub's API](v3.md)).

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
  parts can go straight to storage.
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
  `422 import rejected: …`, and nothing is kept.

Each request makes a fixed number of subrequests, whatever the size; completing makes about 7.
An upload never completed is aborted a day after its start, and an applied import's object is
deleted ([Deploying](../selfhost/deploy.md)).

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
  no organization owns) is 422. Membership is read when the rule is checked. A merge or a push
  asks the organization fresh, so whoever leaves the team stops bypassing at once. The response lists them as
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

### History and files

These are GitHub's routes, under `/api/v3/repos/:owner/:repo`, in GitHub's shapes
([the GitHub-shaped code API](code.md#github-shaped-code-api-apiv3)):

| Route | What githost adds, and where it stops |
|---|---|
| `GET …/commits?sha=&path=` | Newest first, each with `pushed_by` and `provenance`. A page past 500 commits is 422: follow `Link` |
| `GET …/commits/:ref` | One commit with its files: the first 300, with `total_files` and `files_truncated` when there are more |
| `GET …/compare/:base...:head` | At most 250 commits a page and 300 files; `counts_capped` past 100,000 commits |
| `GET …/branches`, `GET …/tags` | By name, at most 100 a page |
| `GET …/contents/:path?ref=` | A file up to 1 MiB as Base64, or its bytes up to 100 MB with `Accept: application/vnd.github.raw`; a directory's first 1,000 entries |
| `GET …/git/trees/:sha?recursive=1` | A whole tree, up to 100,000 entries |
| `GET …/readme`, `GET …/readme/:dir` | Rendered with `Accept: application/vnd.github.html` |
| `GET …/tarball/:ref`, `GET …/zipball/:ref` | Up to 100,000 files and 1 GiB; past that, 413 |

Blame and highlighted source are on the file's pages, not in the API.
