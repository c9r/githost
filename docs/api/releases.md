---
title: Releases and forks
description: "Tags, releases and release assets, and forks, in GitHub's v3 shapes."
order: 10
---

# Releases and forks

## GitHub v3: tags and releases

GitHub's REST v3 shapes, at `/api/v3`, with GitHub's fields, errors and paging
([conventions](index.md#conventions)). Reads need read access; writes need write access.

### Tags
- `GET /api/v3/repos/{owner}/{repo}/tags` → `[{name, commit: {sha, url}, zipball_url, tarball_url, node_id}]`,
  by name, descending. `commit.sha` is the commit an annotated tag points to.
- `GET …/git/refs/tags` and `…/git/matching-refs/tags/{prefix}` → `[{ref, node_id, url, object: {sha, type, url}}]`
  (by name). `object.type` is `tag` for annotated tags (`sha` is the tag object), `commit` otherwise.
  `…/git/refs/tags/{name}` returns the one ref if it exists, otherwise the refs under it (404 if none);
  `…/git/ref/tags/{name}` returns exactly one or 404.
- `GET …/git/tags/{sha}` → an annotated tag object: `{node_id, tag, sha, url, message, tagger: {name, email, date}, object: {sha, type, url}, verification}`.
  `verification.verified` is always false (signatures aren't checked; `reason` is `unsigned` or `unknown_key`).

### Releases
A release belongs to a tag (one release per tag). Its **author is the authenticated principal**,
never commit metadata (`author.type` is `Bot` for agents, `User` for users; `author.kind` is
ours: `agent`, `user` or `admin`).

- `GET …/releases` → newest first. Drafts appear only to writers.
- `POST …/releases` `{tag_name, target_commitish?, name?, body?, draft?, prerelease?, make_latest?}` → 201, `Location`.
  If the tag doesn't exist and the release isn't a draft, the tag is created at `target_commitish`
  (a branch, tag or commit id; default: the default branch), in the same transaction as the
  release: compare-and-swap, logged in the ref log and `/acceptance/repos/<r>/log`, attributed to
  the caller, subject to the caller's ref scope and protected patterns (403 otherwise; a scoped
  agent can still release a tag that exists). Errors: 422 `already_exists` (tag has a release),
  422 `invalid` (bad tag name or target), 409 (the tag appeared concurrently; retry).
  `make_latest`, as on GitHub: `"true"` makes it the latest release until a later one is
  published, `"false"` keeps it from being the latest, and `"legacy"` goes by publication date, as
  a release without it does. A prerelease can't be the latest (422).
- `GET …/releases/{id}`, `GET …/releases/latest` (the newest published that isn't a prerelease,
  unless `make_latest` says otherwise),
  `GET …/releases/tags/{tag}` (published only, as on GitHub; ours: writers also find a draft by
  its tag, so its `html_url` opens for them).
- `PATCH …/releases/{id}` any of the create fields. `draft: false` publishes (sets `published_at`,
  creates the tag if missing, as above).
- `DELETE …/releases/{id}` → 204. Deletes its assets; the tag stays.

**Release**: `{url, html_url, assets_url, upload_url, tarball_url, zipball_url, id, node_id, tag_name, target_commitish, name, body, draft, prerelease, created_at, published_at, author, assets}`.
With `Accept: application/vnd.github.html+json` (or `full+json`), as on GitHub, each release
also has `body_html`: the notes rendered by the engine's markdown, as READMEs are (CommonMark
with GitHub's extensions, sanitized; at most 128 KiB of each body). One engine call per response,
whatever the page size; none when no release has notes. As on GitHub, `body_html` autolinks
`#n` (to the issue or pull request here, when it exists), `owner/repo#n` (to that issue, not
looked up), commit ids of 7–40 hex digits (to the commit, when one exists here) and `@login` (to
the account, when it exists), outside code and links; links are root-relative. The lookups are
one call each for the whole response (Repo, directory; the engine resolves commit ids in its render call): at most 7
subrequests. `html_url` opens the release's page in
the web UI (`/<owner>/<repo>/releases/tag/<tag>`); the list is at `/<owner>/<repo>/releases`, and
tags at `/<owner>/<repo>/tags`.

### Release assets
Bytes live in R2 (`assets/r<repo id>/<release>/<asset>`: renames move nothing); a request never holds them in memory.

- `POST …/releases/{id}/assets?name=&label=` with the bytes as the body (`Content-Type` is kept;
  `Content-Length` required, at most 100 MB, one R2 put) → 201 asset. This is `upload_url`.
  Names outside `[A-Za-z0-9._+@~-]` have those characters replaced by `.`; a name already
  uploaded on the release is 422 `already_exists`. At most 1000 assets per release.
- Larger assets (ours; GitHub has no equivalent): `POST …/releases/{id}/assets/uploads?name=&label=&size=&part_size=`
  → 201 `{…asset (state "starter"), part_size, parts, parts_url, complete_url}` (`part_size`: 5 MiB..64 MiB,
  default 64 MiB). `PUT parts_url` (`…/releases/assets/{asset}/parts/{n}`, n from 1) with each part
  (every part but the last exactly `part_size`) → `{part_number, etag}`; then
  `POST complete_url` (`…/releases/assets/{asset}/complete`) `{parts: [{part_number, etag}]}` → the asset,
  state `uploaded`. Each request is one R2 call. Until complete, the asset isn't downloadable; an
  upload to the same name starts over.
- `GET …/releases/{id}/assets` → the release's assets.
- `GET …/releases/assets/{asset}` → the asset as JSON; with `Accept: application/octet-stream`, its
  bytes (200, streamed from one R2 get; GitHub redirects, we answer directly).
- `GET /{owner}/{repo}/releases/download/{tag}/{name}` (`browser_download_url`): the bytes, with
  any credential above (browsers: the session cookie). Downloads count in `download_count`.
- `PATCH …/releases/assets/{asset}` `{name?, label?}`, `DELETE …/releases/assets/{asset}` → 204.
  A `label` is at most 1,000 characters: a longer one is refused with `422` (`field: "label"`), on upload too.

**Asset**: `{url, browser_download_url, id, node_id, name, label, state, content_type, size, download_count, created_at, updated_at, uploader}`.

## GitHub v3: forks

A fork **shares its parent's packs** in R2: nothing is copied when it is made, its own pushes
add packs under its own storage key, and a per-network ledger keeps shared packs alive while any
repository of the network lists them. The ledger knows repositories by storage key (`r<id>`),
so renames don't disturb it. Clone, fetch and push work as on any repository,
at `/<owner>/<name>.git`.

- `POST /api/v3/repos/{owner}/{repo}/forks` `{organization?, name?, default_branch_only?}` (read
  access) → 202, the new repository `{id, name, full_name, fork: true, parent, source,
  default_branch, clone_url, …}`. The fork is `<organization or you>/<name>`; `name` defaults to
  the parent's (to `<repo>-<you>` when forking into the parent's own owner). As for creating a
  repository: site administrators fork anywhere, users into their own account, org owners into
  their org (403 otherwise; in an org you become the fork's admin). A taken name is 422
  `already_exists`; an unknown organization 422. The fork gets the parent's branches and tags (or
  only the default branch), logged in its ref log as made by you (reason `fork`), and the parent's
  visibility (acceptance repositories are always private). At most 10 subrequests, none of them
  to the engine or R2.
- `GET /api/v3/repos/{owner}/{repo}/forks` → the forks made from this repository, newest first
  (`forked_by` is ours).
- `POST /api/v3/repos/{owner}/{fork}/merge-upstream` `{branch}` (write access to the branch) →
  `{message, merge_type: "fast-forward" | "merge" | "none", base_branch}`: brings the fork's branch
  up to the parent's, creating it if the fork doesn't have it. A branch that has diverged gets a
  merge commit, unless it requires linear history. It's held to what a push of the result would be:
  path grants, protection and push hooks. The objects come through the engine, never the client.
  409 if the two conflict (nothing changes), 422 if the repository isn't a fork or the parent lacks
  the branch, 403 if you can't read the parent.

**Consistency.** Cross-repository views (`/api/events`, `/api/repos/:repo/events`, activity,
`/api/repos`, `/api/pulls`) read one Tenant (the org's or user's index), which Cloudflare
Queues feed after a write returns (Repo DO outbox → `events` → router → `index`); a repository
of another org that you hold a role on reaches your own Tenant one step later. Losing a role
hides that repository from you in the same request. They are eventually consistent: a
write shows up there typically within tens of milliseconds locally (median 26 ms, max 50 ms
in githost's tests), never before the write itself returned. A client that must see its own
write polls, or long-polls the feed with `wait`. Per-repository reads (`refs`, `log`,
`reviews`, `commits`, …) read the repository itself and are immediate.
