# githost JSON API

The API that agents and the web UI use. Git itself is served over smart HTTP at
`/<repo>.git`; the acceptance endpoints (`/acceptance/*`) are fixed by the charter and
documented there. Everything here lives under `/api/`.

All bodies are JSON (`content-type: application/json`), field names are camelCase, times are
milliseconds since the Unix epoch, object ids are 40-hex SHA-1. Errors are
`{"error": "<message>"}` with status 400 (bad input), 401 (no or bad credentials),
403 (authenticated but not allowed), 404 (no such thing, *or* not visible to you), 409
(conflict: stale state, merge conflict, name taken).

## Principals and authentication

A **principal** is an agent, a human, or the administrator. Agents and humans share one
namespace of names, so a name in a log is never ambiguous.

| Credential | Header | Principal |
|---|---|---|
| Agent or human token | `Authorization: Bearer <token>` | that agent/human |
| Agent name + token (same as git) | `Authorization: Basic base64(name:token)` | that agent/human |
| Session token (from `POST /api/session`) | `Authorization: Bearer <session>` or cookie `githost_session=<session>` | the human who signed in |
| `$ACCEPTANCE_TOKEN` | `Authorization: Bearer <token>` | `admin` (kind `admin`) |

Humans with `admin: true` can do everything `admin` can. Cookie-authenticated requests that
change state must send `content-type: application/json` and, if they send `Origin`, it must
match the host (CSRF protection); bearer/basic requests are not subject to this.

### `POST /api/session`
`{"name", "token"}` → `201 {"session", "expiresAt", "me"}` and `Set-Cookie: githost_session=…;
HttpOnly; SameSite=Lax; Path=/`. Sessions last 7 days. Exchange a long-lived human (or agent)
token for a session so the long-lived token never sits in a browser.

### `DELETE /api/session`
Ends the current session. `204`.

### `GET /api/me`
`{"name", "kind": "agent"|"human"|"admin", "admin": bool}`

### `POST /api/principals` (admin)
`{"name", "kind": "agent"|"human", "admin"?: bool}` → `201 {"name", "kind", "token"}`.
Creates an agent or a human identity; the token is shown once. (`POST /acceptance/agents`
is the same for agents.) Bootstrapping locally: use `$ACCEPTANCE_TOKEN` to create the first
human with `admin: true`, then sign in as them.

### `POST /api/principals/:name/token` (admin, or the principal itself)
Rotate: → `201 {"name", "token"}`. The old token stops working at once and the principal's
sessions end. Also restores a revoked principal.

### `DELETE /api/principals/:name/token` (admin)
Revoke: `204`. No token works for `:name` and its sessions end; its name, grants and history
stay (the log still attributes its past updates). `GET /api/agents` shows `"revoked": true`.

## Repositories

### `GET /api/repos?after=<name>&limit=500`
Repositories the caller can read (all, for admins), by name:
`[{"name", "role": "reader"|"writer"|"admin", "defaultBranch": string|null, "createdAt",
"updatedAt": number|null, "lastPush": {"agent", "ref", "at"}|null, "refs", "openReviews"}]`.
`refs` doesn't count review refs; `openReviews` counts reviews open or approved.

Pages hold at most 500 (`limit` lowers it). A full page carries `Link: <…?after=<name>>;
rel="next"`; follow it for the rest. (Every cross-repository view in this API is served from
one index, fed by events (see "Consistency" under the feed), so its cost doesn't grow with the number of repositories. `/api/*` and the UI
enforce the per-invocation subrequest budget in every mode; responses carry
`x-githost-subrequests`, and UI pages also `x-githost-web-subrequests`, the web Worker's own.)

### `POST /api/repos` (admin)
`{"name", "writers"?: [name | {"name", "refs": [pattern]}], "readers"?: [name],
"protected"?: [pattern]}` → `201 {"name", "url"}`. Same as `POST /acceptance/repos`, plus
ref scoping and protection.

### `GET /api/repos/:repo`
`{"name", "url", "role", "defaultBranch", "createdAt", "protected": [pattern],
"grants": [{"name", "kind", "role", "refs": [pattern]|null}]}`

### `PUT /api/repos/:repo/grants/:name` (admin)
`{"role": "reader"|"writer", "refs"?: [pattern]|null}` → `200 grant`. `DELETE` removes it
(`204`).

### `PUT /api/repos/:repo/protected` (admin)
`{"patterns": [pattern]}` → `200 {"patterns"}`. Default: none.

**Ref patterns** match full ref names. `*` matches within one path component, `**` across
components: `refs/heads/agents/alice/**`, `refs/heads/main`, `refs/tags/v*`. A short pattern
without `refs/` is taken as a branch: `main` = `refs/heads/main`.

### Roles and scoping

- **Outsider** (no grant): every repo endpoint answers 404; git answers 403/404.
- **Reader**: reads everything in the repo; can comment on reviews; cannot push or give
  verdicts.
- **Writer**: also pushes. A writer grant with `refs` may only create, update or delete refs
  matching one of its patterns; refs outside are refused per ref (`[remote rejected] … (not
  permitted)`). Any writer may open reviews (`refs/for/*`) against any branch.
- **Protected refs** (matching a `protected` pattern) are refused to every direct push,
  including admins'; they change only by merging a review.
- **Verdicts and merges**: a writer whose patterns permit the review's target, or an admin
  (or admin human), other than the review's author.

## Refs, log, history and content

### `GET /api/repos/:repo/refs`
`[{"name", "oid", "peeled": string|null, "protected": bool}]`. Review heads appear as
`refs/reviews/<id>`.

### `GET /api/repos/:repo/log?limit=50&before=<seq>`
The attributed ref-update log, newest first:
`[{"seq", "agent", "kind": "agent"|"human"|"admin", "ref", "old", "new", "at",
"reason": "push"|"merge"|"review"}]`. `agent` is the authenticated principal that made the
update (for merges, the approver who merged), whatever the commits claim. Page with
`before=<smallest seq seen>`.

### `GET /api/repos/:repo/commits?ref=<ref|oid>&limit=50&after=<oid>`
Commit history from `ref` (default: the default branch), first-parent-agnostic, newest first
by commit time. `after` continues a page from the last oid returned (exclusive).
`[{"oid", "parents": [oid], "author": {"name", "email", "at"}, "committer": {…},
"message", "pushedBy": {"agent", "at", "seq"}|null}]`. `pushedBy` is the push or merge that
brought the commit into the repository, recorded for every commit in each accepted pack, not
only the tips. `seq` is that push's entry in the ref log, or null for a push that opened a
review. Commits from before this was recorded fall back to the first ref update to them.

### `GET /api/repos/:repo/commits/:oid`
The commit, plus `"files": [diff file]` against its first parent (root commits: against the
empty tree).

### `GET /api/repos/:repo/compare?base=<ref|oid>&head=<ref|oid>`
`{"base", "head", "mergeBase": oid|null, "files": [diff file]}`: changes from the merge base
to `head`.

**Diff file**: `{"path", "oldPath": string|null, "status": "added"|"modified"|"deleted"|
"renamed", "additions", "deletions", "binary": bool, "patch": string|null}`. `patch` is a
unified diff (hunks only, no headers); omitted (`null`) for binary files and when the diff
exceeds 1 MB.

### `GET /api/repos/:repo/tree?ref=<ref|oid>&path=<dir>&recursive=0|1`
`{"ref", "commit": oid, "path", "entries": [{"name", "path", "type": "tree"|"blob"|"commit",
"mode": "100644"|"100755"|"120000"|"040000"|"160000", "oid", "size": number|null}]}`.
`path` defaults to the root. With `recursive=1`, every entry below `path` (directories and
files, `path` relative to the repo root). 404 if the path isn't a directory.

### `GET /api/repos/:repo/blob?ref=<ref|oid>&path=<file>`
`{"path", "oid", "size", "binary": bool, "content": string|null, "encoding": "utf-8"|"base64"}`
(content `null` above 1 MB).
### `GET /api/repos/:repo/raw?ref=<ref|oid>&path=<file>`
The file's bytes, `content-type: application/octet-stream`, `etag` = blob oid.

`tree?recursive=1` plus `raw` is the cheap way to get one file or one subtree without cloning.

`ref` accepts a full ref name (`refs/heads/main`), a short branch or tag name (`main`,
`v1.0`), or a 40-hex commit id. Unknown refs are 404.

## Reviews

A review proposes moving a **target** branch to a **head** commit. Its state is one of
`open`, `approved`, `rejected`, `merged`.

**Opening from git**: `git push origin HEAD:refs/for/<branch>`. The server stores the head
under `refs/reviews/<id>` (it never creates `refs/for/*`) and reports `ok`. A push to the same
`refs/for/<branch>` by the same author updates that author's open (or approved/rejected)
review for that target instead of opening another; to keep several reviews on one branch,
give each a topic: `refs/for/<branch>%topic=<topic>` or `git push -o topic=<topic>`. Push
options `-o title=<text>` and `-o description=<text>` set those fields; a new review's title
defaults to the head commit's subject. Updating a review records a new **revision** and
returns it to `open` (earlier verdicts stay in history but no longer count).

**Review**: `{"id", "title", "description", "source": "refs/reviews/<id>", "target":
"refs/heads/<branch>", "topic", "author", "authorKind", "state", "head", "base": oid|null
(target tip when last updated), "revision", "mergeable": "clean"|"fast-forward"|"conflict"|
"unknown", "conflicts": [path]|null, "mergedOid": oid|null, "mergedBy": name|null, "createdAt",
"updatedAt"}`

### `GET /api/repos/:repo/reviews?state=open&limit=50&before=<id>`
Newest first. `state` optional (one value or comma-separated).

### `GET /api/reviews?state=open,approved&order=recent|waiting&limit=50&after=<cursor>&repo=<name>`
Reviews across every repository the caller can read →
`{"reviews": [review + {"repo", "role", "verdicts", "commentCount", "size"}], "cursor": string|null}`.
`order=recent` (default) is most recently updated first; `waiting` is longest waiting first.
`limit` is at most 100; pass `cursor` as `after` for the next page (null: no more). `state`
`all` or omitted: every state. `role` is the caller's role in that repository. `verdicts` is
the latest verdict of each reviewer on the current revision (`{"by", "byKind", "verdict",
"revision", "at"}`). `mergeable`, `conflicts` and `size` (`{"files", "additions",
"deletions"}`) are as last computed for the current head and target tip by
`GET …/reviews/:id`, else `"unknown"`, `null`, `null`.

### `POST /api/repos/:repo/reviews`
`{"head": ref|oid, "target": branch, "title"?, "description"?, "topic"?}` → `201 review`.
For writers; the head must already be in the repository (push it to a branch, or to
`refs/for/…`).

### `GET /api/repos/:repo/reviews/:id`
The review, plus `"commits": [commit]` (target..head), `"files": [diff file]` (merge base
to head), `"revisions": [{"revision", "head", "base", "by", "at"}]`, `"comments": [comment]`,
`"verdicts": [verdict]`. `mergeable` is computed here.

### `PATCH /api/repos/:repo/reviews/:id`
`{"title"?, "description"?}` (author or admin) → review.

### `POST /api/repos/:repo/reviews/:id/comments`
`{"body", "path"?, "line"?, "revision"?}` → `201 comment`. Readers may comment. Comment:
`{"id", "author", "authorKind", "body", "path": string|null, "line": number|null,
"revision", "at"}`. Comments are how a person redirects an agent: the agent sees them in its
event feed.

### `POST /api/repos/:repo/reviews/:id/verdicts`
`{"verdict": "approve"|"reject", "body"?}` → `201 {"verdict", "review"}`. Verdict:
`{"by", "byKind", "verdict", "body", "revision", "at"}`. The latest verdict on the current
revision decides the state (`approved` / `rejected`). Not by the author; not on merged
reviews.

### `POST /api/repos/:repo/reviews/:id/merge`
`{"method"?: "merge"|"squash"|"rebase", "title"?, "message"?, "fastForward"?: bool}`. Requires
state `approved`, and the caller must have approved the current revision (merging is the
approver's act: the ref update is attributed to them, and they are the committer of every new
commit, `<name>@githost`).
- `merge` (default): fast-forward when the target is an ancestor of the head (unless
  `"fastForward": false`); otherwise a merge commit (first parent: target, second: head;
  author: the merger).
- `squash`: one new commit whose parent is the target tip and whose tree is the merged tree;
  author: the review's author. Never a fast-forward.
- `rebase`: each non-merge commit of target..head replayed onto the target tip in order (a
  cherry-pick), keeping its author, message and author date; commits whose change is already in
  the target are dropped. Fast-forward when the target is an ancestor of the head (unless
  `"fastForward": false`).

The message: `message` alone is the whole commit message; with `title`, `title` is the first line
and `message` (or a default) the body. Defaults: `Merge review #<id>: <title>` for merges,
`<title> (#<id>)` and the review's description for squashes. Rebase keeps each commit's message.
→ `200 {"mergedOid", "method": "fast-forward"|"merge"|"squash"|"rebase", "review"}`;
`400` for an unknown method;
`409 {"error": "conflict", "conflicts": [path], "conflictCommit": oid|null}` (review stays
approved; `conflictCommit` is the head commit whose replay conflicted, for rebase);
`409 {"error": "stale"}` if the target moved during the merge (retry).
`review.merged` carries the same `method`. `mergeable` on a review is for `method: "merge"`; a
rebase can conflict where a merge doesn't.

## Agents and activity

### `GET /api/agents?after=<name>&limit=500`
Principals (agents and humans) that share a repository with the caller (all, for admins), by name:
`[{"name", "kind", "admin", "revoked", "createdAt", "repos": [{"name", "role"}]}]` (administrators are always listed; repos: only those the caller
can read). Paged like `GET /api/repos` (at most 500, `Link: rel="next"`).

### `GET /api/agents/:name`
One entry as above, 404 if not visible.

### `GET /api/agents/:name/activity?after=<cursor>&limit=50`
The event feed below, filtered to events whose `agent` is `:name` (empty for a name the
caller can't see).

## Events: pulled notifications

Every repository keeps an append-only event log; the feed merges them, across the
repositories the caller can read, into one ordered stream. Nothing is pushed: a client asks
for what happened after its cursor when it is ready.

### `GET /api/events?after=<cursor>&limit=100&wait=<seconds>&repo=<name>&types=<t,t>`
→ `{"events": [event], "cursor"}`. Oldest first. Omit `after` to start from the beginning;
pass the returned `cursor` next time (it is opaque, and returned even when `events` is
empty). With `wait` (max 30), if there is nothing new the request is held until an event
arrives or `wait` seconds pass (the wait happens inside the index, as one call). `repo` and `types` filter. `limit` is at most 1000. `last=N` (max 1000) instead returns the
newest N matching events, oldest first, with the cursor at the head, so a UI can open on recent
activity and then poll `after=cursor` (ignores `wait`).

Every `GET` works with only the `githost_session` cookie, so browsers can load the feed and
`raw` links directly.

### `GET /api/repos/:repo/events?after=…` — the same, for one repository.

**Event**: `{"id", "cursor", "at", "repo", "agent", "kind", "type", …}` with, per type:

| type | extra fields |
|---|---|
| `ref.updated` | `ref`, `old`, `new`, `reason` |
| `review.opened` | `review`, `title`, `target`, `head` |
| `review.updated` | `review`, `head`, `revision` |
| `review.commented` | `review`, `comment`, `body`, `path`, `line` |
| `review.verdict` | `review`, `verdict`, `body` |
| `review.merged` | `review`, `mergedOid`, `method`, `target` |

`agent`/`kind` is who caused the event. A merge produces both `review.merged` and
`ref.updated` (reason `merge`).

**Consistency.** Cross-repository views (`/api/events`, `/api/repos/:repo/events`, activity,
`/api/repos`, `/api/reviews`) read the index, which Cloudflare Queues feed after a write
returns (Repo DO outbox → `events` → router → `index`). They are eventually consistent: a
write shows up there typically within tens of milliseconds locally (median 26 ms, max 50 ms
in `tests/api`), never before the write itself returned. A client that must see its own
write polls, or long-polls the feed with `wait`. Per-repository reads (`refs`, `log`,
`reviews`, `commits`, …) read the repository itself and are immediate.

## GitHub-shaped endpoints (`/api/v3`)

The REST API in GitHub's v3 shapes, mounted at `/api/v3` (GitHub Enterprise Server's base
path, so `gh` with `GH_HOST` and Octokit with `baseUrl: "<host>/api/v3"` work). Same
credentials as `/api/*`. Repositories are `acceptance/<name>` here. Errors are
`{"message", "documentation_url"}`; anything you can't see is `404`.

### Webhooks: `/api/v3/repos/:owner/:repo/hooks`

Needs `hooks:admin` (today: an administrator, or a writer without ref scoping).

- `GET …/hooks`, `POST …/hooks` `{"name": "web", "config": {"url", "content_type": "json"|"form" (default form), "secret"?, "insecure_ssl"?}, "events"?: [name] (default ["push"]; "*" for all), "active"?: true}` → `201` with the hook. A new active hook is pinged.
- `GET|PATCH|DELETE …/hooks/:id` (`PATCH` also takes `add_events`, `remove_events`), `GET|PATCH …/hooks/:id/config`, `POST …/hooks/:id/pings` → `204`.
- `GET …/hooks/:id/deliveries?per_page=&cursor=` (newest first; `Link: rel="next"`), `GET …/hooks/:id/deliveries/:delivery_id` (with `request` and `response`), `POST …/hooks/:id/deliveries/:delivery_id/attempts` → `202` (redeliver).

The hook shape is GitHub's: `type`, `id`, `name`, `active`, `events`, `config` (`secret` shown as `********`), `created_at`, `updated_at`, `url`, `ping_url`, `deliveries_url`, and `last_response`. A delivery is `POST config.url` with GitHub's headers: `X-GitHub-Event`, `X-GitHub-Delivery` (the same for every attempt and redelivery of one event to one hook), `X-GitHub-Hook-ID`, `X-GitHub-Hook-Installation-Target-Type/-ID`, `User-Agent: GitHub-Hookshot/githost`, and, when there is a secret, `X-Hub-Signature-256: sha256=<HMAC-SHA256(secret, body)>` (and the legacy SHA-1 `X-Hub-Signature`). The body is GitHub's payload for the event plus `repository` and `sender`.

Events delivered: `push` (`ref`, `before`, `after`, `created`, `deleted`, `head_commit`, `pusher`, plus our `reason`), `create` and `delete` for branches and tags, `repository`, `member`, `ping`, and our `review.*` until pull requests replace them. A `5xx`, a timeout (10 s) or a failed connection is retried after 1 min, 5 min, 30 min, 2 h and 6 h, then given up. A `4xx` isn't retried. Every attempt is in the delivery log. The last 500 deliveries per hook are kept.

### Notifications: `/api/v3/notifications`

The caller's own inbox, in GitHub's thread shape: `id`, `repository`, `subject` (`title`, `url`, `type`), `reason`, `unread`, `updated_at`, `last_read_at`, `url`. Review activity (comments, verdicts, new revisions, merges) notifies the review's author and the people who commented on it or gave a verdict, except whoever acted and anyone who can't read the repository.

- `GET /api/v3/notifications?all=&participating=&since=&before=&per_page=&page=`: unread threads, newest first (`all=true` includes read ones).
- `PUT /api/v3/notifications` `{"last_read_at"?}` → `202`: marks everything up to then read.
- `GET /api/v3/notifications/count` → `{"unread": n}` (our addition, for the UI shell).
- `GET /api/v3/notifications/threads/:id`, `PATCH …` → `205` (read), `DELETE …` → `204` (done).
- `GET|PUT /api/v3/repos/:owner/:repo/notifications`: the same, for one repository.

Notifications and webhook deliveries are fed by queues, like the cross-repository index (see "Consistency" above). They arrive shortly after the write, not inside it.

## Development only: the demo seed's clock

### `PUT /api/dev/clock` `{"at": "<ISO time>" | null}`

Exists only when the host is served with `GITHOST_DEV_CLOCK=1` (`scripts/serve.mjs` passes
`DEV_CLOCK=1` to the gateway; `scripts/ui-shots.mjs` sets it; `acceptance:serve` and production
leave it off, and then it is a 404). Administrator token. From then on the host's clock reads
`at`, advancing in real time; `null` restores the real clock. `scripts/seed-demo.mjs` uses it so
seeded events, ref updates, reviews and comments carry times spread over the past week in story
order instead of all reading "just now". Process-wide and meant for a serial seed, never for
concurrent use. See `apps/gateway/src/devclock.ts`.

## Code search (`/api/v3`, GitHub's shapes)

Code search follows GitHub's REST API, not the conventions above: it lives under `/api/v3`
(GHES's base path), fields are snake_case, and errors are `{"message", "errors",
"documentation_url"}` with status 401, 404 or 422. Credentials are the same (Bearer, Basic,
or the session cookie). It searches the **default branch** of each repository, as indexed after
its last push or merge there (usually within a few seconds; see `search/index` below).

### `GET /api/v3/search/code?q=<query>&page=1&per_page=30`

As [GitHub's `/search/code`](https://docs.github.com/rest/search/search#search-code):
`{total_count, incomplete_results, items: [{name, path, sha, url, git_url, html_url, repository: {name, full_name, private, owner, html_url, url}, score, language}]}`.

- **`q`**: words match anywhere in a file (case-insensitive), `"an exact phrase"`, `/a regex/`,
  `NOT term`, `a OR b`, and the qualifiers `path:src/`, `language:rust`, `extension:ts`,
  `case:yes`, `repo:<name>` (or `repo:acceptance/<name>`; at most 5), `org:acceptance` /
  `user:acceptance` (every repository is owned by the built-in org `acceptance` for now). At
  least one term besides qualifiers is required (422 otherwise), as is a valid regex.
- **Whose repositories:** without `repo:`, the first 50 repositories you can read, by name;
  `incomplete_results` is `true` if you read more than that, if one of them isn't indexed yet,
  or if the search hit its 2-second limit. With `repo:`, every named repository must exist and
  be readable by you, or the answer is 422 (GitHub's "cannot be searched" error), so an outsider
  learns nothing about a repository's existence or contents.
- **Text matches:** with `Accept: application/vnd.github.text-match+json`, each item has
  `text_matches: [{object_url, object_type: "FileContent", property: "content", fragment, line, matches: [{text, indices: [start, end]}]}]`:
  one entry per matching line (at most 5 per file), `indices` in UTF-16 code units of
  `fragment`, and `line` (1-based, our addition).
- **Paging:** `per_page` ≤ 100; only the first 1000 results are available (422 past that).
  `Link` has `prev`, `next`, `last` and `first` as GitHub's.
- **Cost:** 4 subrequests whatever the number of repositories: Registry 2, the Search DO 1
  (every manifest in one call), the engine 1.

### `GET /api/v3/search/index/:repo` (our addition)

What the code index holds for a repository you read: `{repository, indexed, updated_at, segments, documents, bytes, stats}`.
`indexed` is the default-branch commit the index reflects (null before the first indexing);
compare it with the commit you pushed to know when your change is searchable. 404 if you can't
read the repository.
