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
  agent can still release a tag that exists). A caller limited to some paths, a job's token
  included, can target only a commit that is or was a branch's or a tag's here
  (403 otherwise). Errors: 422 `already_exists` (tag has a release),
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
The notes are Markdown; `Accept: application/vnd.github.html+json` (or `full+json`) on the reads adds
them rendered, as `body_html`. `html_url` opens the release's page in
the web UI (`/<owner>/<repo>/releases/tag/<tag>`); the list is at `/<owner>/<repo>/releases`, and
tags at `/<owner>/<repo>/tags`.

### Release assets

Bytes live in R2 (`assets/r<repo id>/<release>/<asset>`: renames move nothing); a request never holds them in memory.

- `POST …/releases/{id}/assets?name=&label=` with the bytes as the body (`Content-Type` is kept;
  `Content-Length` required, from 1 byte to 2 GiB) → 201 asset. This is `upload_url`.
  A name is 1 to 255 characters, without slashes or control characters (422), and is kept as given;
  GitHub replaces characters it doesn't like. A name already uploaded on the release is 422
  `already_exists`. At most 1000 assets per release.
- One request carries the whole asset, so a host behind Cloudflare also refuses one over its zone's own
  request limit (100 MB on Cloudflare's Free and Pro plans). A larger asset goes in parts, each its
  own request, as an R2 multipart upload (not GitHub's API):
  - `POST …/releases/{id}/assets/uploads?name=&label=` `{size, content_type?}` (1 byte to 2 GiB;
    `content_type` `application/octet-stream` when absent) → 201 asset, `starter`, with its
    `asset_id` and `part_size`. Reserved as an upload is, with the same 422s. The upload's R2 id stays on the
    server: only its uploader sends its parts or completes it (403 for another writer).
  - `PUT …/releases/assets/{asset}/parts/{n}` with a part's bytes as the body (`n` 1 to 10000;
    `Content-Length` required, 411 without; at most 64 MiB, 413 larger) → `{part_number, etag}`.
    Every part but the last is the same size, at least 5 MiB (R2's rule); `part_size` is 64 MiB.
    A part sent again replaces it. After the complete, 409.
  - `POST …/releases/assets/{asset}/complete` `{parts: [{part_number, etag}]}` → 201 asset. Parts R2
    refuses are 400, and the upload stays for a retry; a size other than the one begun is 422, and
    the asset is removed. Completing it again answers the asset.
  - An upload that sends nothing for an hour is removed, its name freed and its bytes uncounted; so
    is one deleted (`DELETE …/releases/assets/{asset}`). Its parts already in R2 go by the bucket's
    lifecycle rule, which aborts an incomplete multipart upload after 7 days by default.
- `GET …/releases/{id}/assets` → the release's assets.
- `GET …/releases/assets/{asset}` → the asset as JSON; with `Accept: application/octet-stream`, its
  bytes (200, streamed from one R2 get; GitHub redirects, we answer directly).
- `GET /{owner}/{repo}/releases/download/{tag}/{name}` (`browser_download_url`): the bytes, with
  any credential above (browsers: the session cookie). Downloads count in `download_count`.
- `PATCH …/releases/assets/{asset}` `{name?, label?}`, `DELETE …/releases/assets/{asset}` → 204.
  A `label` is at most 255 characters: a longer one is refused with `422` (`field: "label"`), on upload too.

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
  "Repository creation failed." with a `custom` field error on `name`, as GitHub answers; an unknown organization 422. The fork gets the parent's branches and tags (or
  only the default branch), logged in its ref log as made by you (reason `fork`), and the parent's
  visibility (acceptance repositories are always private). At most 10 subrequests, none of them
  to the engine or R2.
- `GET /api/v3/repos/{owner}/{repo}/forks` → the forks made from this repository that you can see, newest first.
- `POST /api/v3/repos/{owner}/{fork}/merge-upstream` `{branch}` (write access to the branch) →
  `{message, merge_type: "fast-forward" | "merge" | "none", base_branch}`: brings the fork's branch
  up to the parent's, creating it if the fork doesn't have it. A branch that has diverged gets a
  merge commit, unless it requires linear history. It's held to what a push of the result would be:
  path grants, protection and push hooks. The objects come through the engine, never the client.
  409 if the two conflict (nothing changes), 422 if the repository isn't a fork or the parent lacks
  the branch, 403 if you can't read the parent, 404 if the parent is gone (a repository created
  later under its name is not the parent).

**Consistency.** Cross-repository views (`/api/events`, activity,
`/api/v3/user/repos`) read one Tenant (the org's or user's index), which Cloudflare
Queues feed after a write returns (Repo DO outbox → `events` → router → `index`); a repository
of another org that you hold a role on reaches your own Tenant one step later. Losing a role
hides that repository from you in the same request. They are eventually consistent: a
write shows up there typically within tens of milliseconds locally (median 26 ms, max 50 ms
in githost's tests), never before the write itself returned. A client that must see its own
write polls, or long-polls the feed with `wait`. Per-repository reads (`refs`, `log`,
`reviews`, `commits`, …) read the repository itself and are immediate.
