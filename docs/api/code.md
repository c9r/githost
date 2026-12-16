---
title: Code and search API
description: "GitHub's shapes for contents, trees, blobs, commits and compare, commits githost makes for you, code search, and repository, commit and issue search."
order: 11
---

# Code and search API

## GitHub-shaped code API (`/api/v3`)

GitHub's v3 REST shapes, at `/api/v3`, with GitHub's fields, errors and paging
([conventions](index.md#conventions)). 401 without credentials, 404 for repositories and paths
you can't read. githost adds one field to commit objects: `pushed_by` (`{agent, at, seq}`: who
pushed it).

### `GET /api/v3/repos/{owner}/{repo}/contents/{path}?ref=<ref>`
A directory: `[{"type": "file"|"dir"|"symlink"|"submodule", "size", "name", "path", "sha",
"url", "git_url", "html_url", "download_url", "_links"}]`. A file: the same fields plus
`"content"` (base64) and `"encoding": "base64"`. Above 1 MB, `"content": ""` and
`"encoding": "none"` (fetch it raw). Symlinks have `"target"`. With
`Accept: application/vnd.github.raw` (or `.raw+json`), a file's bytes.
A directory lists at most 1,000 entries, as GitHub's does. Past that the body is the first
1,000, `x-githost-truncated: 1000 of <N> entries` says so, and
`Link: <…/git/trees/{tree sha}>; rel="tree"` points at the full listing.

### `POST /api/v3/repos/{owner}/{repo}/files` (writers): a commit githost makes for you
`{"branch"?, "expect", "from"?, "message"?, "edits": [{"path", "content" | "content_base64" | "delete": true,
"mode"?: "100644"|"100755", "base"?}]}` → `201 {"commit": {"sha", "url", "html_url", "tree", "message"}, "old",
"files": {path: blob sha}}`. One commit of up to 100 files and 1 MiB of content on `branch` (the
default branch if absent), whose author, committer and pusher is you; the log and the `push`
event say so. `expect` is the branch tip you read (null only for an empty repository's first
commit). `base` is the blob you read at that path, or null if it didn't exist. With every edit's
`base` given, the commit goes on whatever the tip is now as long as those files are unchanged
(and `expect` may be left out);
otherwise `409 {"type": "changed", "message"}` names the files that changed, and nothing is
written. Without `base`, the branch must still be at `expect`. Refused with 422: paths that
aren't normalized or have a `.git` segment, a file where a directory is (or the reverse), a
delete of a missing file, other modes; 413 past 1 MiB. Permission and branch protection are a
push's (a new branch's, with `from`). Larger changes and merges are git's.

**A new branch: `from`.** With `from` (a branch name, plain or `refs/heads/…`, or a commit id) and
`branch` naming a branch that doesn't exist, the commit starts `branch` at `from`: its parent is
`from`, each edit's `base` is read there, and the ref update is a creation (`old` is null).
`expect` is left out or null. 422 when `branch` exists or `from` is no commit here; 404 when
`from` names no branch.

### `PUT` and `DELETE /api/v3/repos/{owner}/{repo}/contents/{path}` (writers)
GitHub's "create or update file contents" (`{"message", "content": base64, "sha"?, "branch"?}` →
201 created or 200 updated, `{"content", "commit"}`) and "delete a file" (`{"message", "sha",
"branch"?}` → 200 `{"content": null, "commit"}`): one-file commits through the same call. `sha` is
the blob being replaced, required when the file exists (422 without it, 409 when it's stale).

### `GET /api/v3/repos/{owner}/{repo}/git/trees/{sha}?recursive=1`
`{"sha", "url", "tree": [{"path", "mode", "type": "blob"|"tree"|"commit", "sha", "size"?,
"url"?}], "truncated"}`. `sha` is a tree, commit, or ref name. Truncated past 100,000
entries.

### `GET /api/v3/repos/{owner}/{repo}/git/blobs/{sha}`
`{"sha", "node_id", "size", "url", "content", "encoding": "base64"}`. 403 `too_large` above
100 MB. `Accept: application/vnd.github.raw` returns the bytes.

### Making a commit from its parts (writers)
GitHub's git database, for clients that write without git: Octokit, release tools, most bots. Make
the blobs, a tree over the branch's, and a commit, then point a ref at it:

```bash
api=https://githost.example/api/v3/repos/acme/web/git
post() { curl -sf -H "Authorization: Bearer $TOKEN" "$api/$1" -d "$2"; }
main=$(curl -sf -H "Authorization: Bearer $TOKEN" "$api/ref/heads/main" | jq -r .object.sha)
tree=$(post trees "{\"base_tree\": \"$main\", \"tree\": [
  {\"path\": \"docs/hello.md\", \"mode\": \"100644\", \"type\": \"blob\", \"content\": \"Hello\\n\"}]}" | jq -r .sha)
commit=$(post commits "{\"message\": \"Say hello\", \"tree\": \"$tree\", \"parents\": [\"$main\"]}" | jq -r .sha)
post refs "{\"ref\": \"refs/heads/hello\", \"sha\": \"$commit\"}"
```

Each answers 201 with the object, and `Location`.

- `POST …/git/blobs` `{"content", "encoding"?: "utf-8"|"base64"}` → `{"sha", "url"}`.
- `POST …/git/trees` `{"tree": [{"path", "mode", "type"?, "sha" | "content"}], "base_tree"?}` → the
  tree, as `GET …/git/trees/{sha}` lists it. Paths may be nested. With `base_tree`, everything not
  named stays, and `"sha": null` takes a path out; without it, the tree holds only what you name.
- `POST …/git/commits` `{"message", "tree", "parents"?, "author"?, "committer"?, "signature"?}` → the
  commit. The author is you unless you name one (`{"name", "email", "date"?}`), and the committer is
  the author. `GET …/git/commits/{sha}` reads one back.
- `POST …/git/tags` `{"tag", "message", "object", "type", "tagger"?}` → an annotated tag's object. Its
  `refs/tags/…` is a `POST …/git/refs` of its own.

**A ref you write is a push.** `POST …/git/refs` `{"ref": "refs/heads/…", "sha"}` makes one, and
`PATCH …/git/refs/{ref}` `{"sha", "force"?}` moves one, with `{ref}` as `heads/main` or `tags/v1`.
Branch protection, path limits and push hooks decide it as they would a push, it starts the same
workflows, and a tip it replaces [is kept](archived-refs.md). 422 says why not: `Reference already
exists`, `Reference does not exist`, `Update is not a fast forward` (without `force`), `Object does not
exist`, or what a push would have been told. `DELETE …/git/refs/{ref}` deletes one, and
`GET …/git/ref/{ref}`, `…/git/matching-refs/{prefix}` and `…/git/refs` read them.

**What you may name.** A commit, as a ref's `sha`, a parent or a `base_tree`, must be one this
repository's own branches, tags, pull requests or kept tips reach, or one you just made. A commit
that only another repository of its fork network has doesn't exist here. In a history of hundreds of
thousands of commits, one too far back to find in time reads the same way: push it with git instead.

**What nothing points at goes.** An object is kept for 7 days after it's made, and for good once a
ref reaches it. It counts toward the owner's storage meanwhile. A repository holds at most 50,000
objects or 1 GiB of them that nothing has come to point at; past that, making another is 422 until
a ref reaches some or they expire.

**Sizes.** A blob's or a tree's request is at most 6 MiB, about 4 MiB of content in Base64; 413 past
it. GitHub takes blobs of 100 MB here: githost doesn't yet, so push larger files with git.

### `GET /api/v3/repos/{owner}/{repo}/commits?sha=<ref>&path=<path>&per_page=30&page=1`
GitHub commit objects, newest first, filtered by `path` as in history by path above.
`per_page` is at most 100. Follow the `Link: rel="next"` header: it carries a cursor, so each
page costs the same. A bare `page=N` works while it lies within one request's walk, and is
422 beyond that.

### `GET /api/v3/repos/{owner}/{repo}/commits/{ref}`
One commit with `"stats"` and `"files"`: GitHub's file shape, `{"sha", "filename", "status":
"added"|"removed"|"modified"|"renamed"|"copied", "additions", "deletions", "changes",
"blob_url", "raw_url", "contents_url", "patch"?, "previous_filename"?}`. As GitHub: the first
300 files, and past them `Link` headers (`rel="next"`, `rel="last"`) to the rest in pages of 100
(`?per_page=` at most 100, and `?page=`), up to 3,000 files. `stats` counts every file. A commit
of more than 3,000 files says so in `x-githost-truncated: 3000 of <n> files listed`.

### `GET /api/v3/repos/{owner}/{repo}/compare/{base}...{head}?page=1&per_page=250`
`{"url", "html_url", "permalink_url", "diff_url", "patch_url", "base_commit": {"sha", "url"},
"merge_base_commit": {"sha", "url"}, "status", "ahead_by", "behind_by", "total_commits",
"commits": [commit], "files": [file]}`. Commits are oldest first, ≤250 a page, with Link
paging. Files are on page 1 only (≤300), as on GitHub; past 300, `x-githost-truncated` says
`300 of <n> files listed`. Counting stops at 100,000 commits: past it the header says `ahead_by`,
`behind_by` and `total_commits` are lower bounds. `base_commit` and `merge_base_commit` carry only
`sha` and `url`. `owner:branch` is accepted, and the owner ignored. 404 when there is no common
ancestor.

### `GET /api/v3/repos/{owner}/{repo}/tarball/{ref}` and `…/zipball/{ref}`
The archive itself (200, streamed: no redirect as on github.com, so clients needn't follow
one), as the archive endpoint above. `ref` defaults to the default branch.

### `GET /api/v3/repos/{owner}/{repo}/readme` and `…/readme/{dir}?ref=<ref>`
The README as a contents file (as `contents/{path}`). With `Accept: application/vnd.github.html`,
the rendering above inside `<div id="readme" class="markdown-body">`, of the first 512 KiB:
a longer README ends with a line saying so, and `x-githost-truncated: the first 512 KiB rendered`;
with
`application/vnd.github.raw`, the bytes. 404 when there is none.

### `GET /api/v3/repos/{owner}/{repo}/blame/{path}?ref=&ranges=` (our addition)
The blame above. GitHub offers blame only through GraphQL.

## Code search (`/api/v3`, GitHub's shapes)

Search follows GitHub's REST API, under `/api/v3`, with GitHub's fields and errors
([conventions](index.md#conventions)): status 401, 404 or 422.

**Search is per repository.** githost keeps a repository's code, commits, issues and pull
requests with the repository itself, not in one index of everything (PRODUCT.md "What githost
holds globally"). So code, commit, and issue and pull request text searches name the
repositories they search with `repo:owner/name` (or `repo:<name>` for the acceptance org's),
**up to 5**. A query without one is GitHub's Validation Failed:

```json
{"message": "Validation Failed", "errors": [{"resource": "Search", "field": "q", "code": "missing",
  "message": "Code search needs a repository: add repo:owner/name (up to 5)."}], "documentation_url": "…", "status": "422"}
```

Every named repository must exist and be readable by you, or the answer is 422 (GitHub's
"cannot be searched" error), so an outsider learns nothing about a repository's existence or
contents. **Signed out**, code, commit, and issue and pull request searches answer when every
`repo:` names a public repository, as that repository's pages do, through the same scrub as any
anonymous answer; a private or missing one answers 404, as its pages do, and a search without
`repo:` asks for one (422), as signed in. Each `repo:` is one call to that repository, which
checks your access and runs the query in the same call: a search costs your credential check (the
anonymous limit, signed out), ≤5 repository calls and, for code and commits, one engine call,
**7 subrequests at most**, signed in or out.
Repository search (`/search/repositories`) stays across everything you can read. So does
**your own involvement**: an issue search with no `repo:` whose involvement qualifiers all name you
(`@me` or your login) or an agent you own is answered from your own inbox (see
`/search/issues` below), e.g. `involves:@me is:open`.

Code search reads the **default branch**, as indexed after its last push or merge there
(usually within a few seconds; see `search/index/:owner/:repo` below).

### `GET /api/v3/search/code?q=<query>&page=1&per_page=30`

As [GitHub's `/search/code`](https://docs.github.com/rest/search/search#search-code):
`{total_count, incomplete_results, items: [{name, path, sha, url, git_url, html_url, repository: {name, full_name, private, owner, html_url, url}, score, language}]}`.

- **`q`**: words match anywhere in a file (case-insensitive), `"an exact phrase"`, `/a regex/`,
  `NOT term`, `a OR b`, and the qualifiers `path:src/`, `language:rust`, `extension:ts`,
  `case:yes`, `repo:owner/name` (required, at most 5), `fork:true|only`. At least one term
  besides qualifiers is required (422 otherwise), as is a valid regex.
- **Forks**, as GitHub: a fork is searched when `repo:` names it; `fork:only` keeps only the
  named repositories that are forks (`fork:true` is accepted and changes nothing, since a named
  fork is searched anyway).
- **`incomplete_results`** is `true` while a named repository's index is missing or behind its
  default branch (asking starts the build; `unindexed`, ours, names the ones with none yet), or
  when the search hit its 2-second limit.
- **Text matches:** with `Accept: application/vnd.github.text-match+json`, each item has
  `text_matches: [{object_url, object_type: "FileContent", property: "content", fragment, line, matches: [{text, indices: [start, end]}]}]`:
  one entry per matching line (at most 5 per file), `indices` in UTF-16 code units of
  `fragment`, and `line` (1-based, our addition). A file with more matching lines than that
  says how many it left out in `text_matches_omitted` (ours), counted among each term's first
  1,000 matches in the file. A line longer than 1,000 characters is cut to a window around its
  first match.
- **What's indexed:** a file's content is searchable when it's text of at most 1 MiB. A larger
  file, a binary one (a NUL byte in its first 8 KiB), or a minified one (lines averaging over
  4,096 bytes) is indexed by path only, so a word in its content never matches it, though its path can. (GitHub doesn't
  index files over 384 KB.) An item matched only by path that way says `path_only: true`
  (ours), and the answer counts every such file in what it searched as `path_only_files`
  (ours, left out when there are none), so a search that found nothing in them says they
  were there.
- **Paging:** `per_page` ≤ 100; only the first 1000 results are available (422 past that).
  `Link` has `prev`, `next`, `last` and `first` as GitHub's.
- **Cost:** your credential check 1, each named repository 1 (access and its index's manifest),
  the engine 1: 3 for one repository, 7 for five.

### `GET /api/v3/search/index/:owner/:repo` (our addition)

What the code index holds for a repository you read: `{repository, indexed, updated_at, segments, documents, bytes, stats}`.
`indexed` is the default-branch commit the index reflects (null before the first indexing);
compare it with the commit you pushed to know when your change is searchable. 404 if you can't
read the repository. 2 subrequests.

## Repository, commit and issue search (`/api/v3`, GitHub's shapes)

### `GET /api/v3/search/repositories?q=<query>&sort=updated&order=desc&page=1&per_page=30`

As [GitHub's `/search/repositories`](https://docs.github.com/rest/search/search#search-repositories):
`{total_count, incomplete_results, items: [{name, full_name, private, visibility, owner, html_url, url, description, default_branch, created_at, updated_at, pushed_at, fork, score}]}`.
Words match repository names and descriptions, as whole words or prefixes. Qualifiers: `in:name`, `in:description`, `org:acceptance`/`user:acceptance`,
`repo:<name>`, `pushed:` and `created:` with GitHub's date syntax (`>2026-01-01`, `>=`, `<`,
`<=`, `2026-01-01..2026-02-01`, `2026-01-01`). Qualifiers alone are a valid query
(`q=org:acceptance`). `sort=updated` orders by last push; otherwise best match. A repository is
searchable by name as soon as it's created, before anything is pushed; a new description is
found a few seconds after it's saved. `pushed_at` moves in steps of an hour: a repository pushed
to every minute shows the first push of each hour (the cost of not writing the shared list on
every push). A site administrator searches every public repository on the instance: each search
looks at the 5,000 most recently pushed (or, with words, the 5,000 newest matches, or with `user:`
5,000 of the owner's) and counts at most 1,000, and says `incomplete_results: true` when either
left something out; narrow the query to see past them. Repositories from before this release show their description, default branch and
`pushed_at` from their next event (a push, an edit, an issue); after an upgrade, descriptions are
filled in within minutes.

### `GET /api/v3/search/commits?q=<query>&sort=author-date|committer-date&order=desc`

As [GitHub's `/search/commits`](https://docs.github.com/rest/search/search#search-commits):
items have `sha`, `html_url`, `commit: {author: {name, email, date}, committer: {…}, message, comment_count}`,
`parents: [{sha, url, html_url}]`, `repository`, `score` (`author`/`committer` accounts are
`null`: commits carry git identities, not githost accounts). Searches the commits reachable
from each repository's default branch, indexed shortly after each push there. Words match the
message. Qualifiers: `repo:`, `org:`/`user:`, `author:`/`committer:` (name or email),
`author-name:`, `author-email:`, `committer-name:`, `committer-email:`, `author-date:`,
`committer-date:` (date syntax as above), `merge:true|false`, `hash:<prefix>`. `repo:` is
required (up to 5; see "Search is per repository" above). Commits a force push removes from
the default branch stay searchable. Messages and signatures are read from git for the page
shown, so the index keeps only what a query filters on. `incomplete_results` is `true` while
the commit walk is behind the default branch. 3 subrequests for one repository (credential
check, the repository, the engine), 7 for five.

It searches every repository you hold a role on: your own, your orgs', and those you
collaborate on, private ones included. It answers from your own tenant in 2 subrequests (your
credential and that tenant), with an exact `total_count` and best match, however many
repositories you read. `repo:` (at most 5) must name repositories you can read (422 otherwise),
public ones you hold no role on included; that adds 1 + named repositories + owners for the
access check and one query of the accounts database for the public ones. Best match is
approximate when `repo:` names repositories you hold no role on (their scores come from another
index); `sort=updated` is exact. A site administrator
searches every public repository (the accounts database keeps public repositories' facts) and
their own private ones, 3 subrequests; to reach a private repository they hold no role on, they
name it with `repo:`, which asks that repository's tenant.

### `GET /api/v3/search/issues?q=<query>&sort=created|updated|comments&order=desc`

As [GitHub's `/search/issues`](https://docs.github.com/rest/search/search#search-issues-and-pull-requests):
items are issue objects (`number`, `title`, `body`, `state`, `state_reason`, `user`, `labels`,
`assignee(s)`, `comments`, `created_at`, `updated_at`, `closed_at`, `html_url`, `url`,
`repository_url`; pull requests add `draft` and `pull_request: {url, html_url, diff_url,
patch_url, merged_at}`), plus `repository` and `score`. Words match titles and bodies, or one
comment (every word in the title and body, or every word in a single comment). Qualifiers:
`is:issue|pr|open|closed|merged|unmerged|draft`, `type:issue|pr`, `state:open|closed`,
`draft:true|false`, `author:`, `assignee:`, `mentions:` (an `@login` in the title, body or a
comment), `commenter:`, `review-requested:`, `involves:` (any of those), with a login or `@me`,
`label:` (repeat for all of several), `no:label|assignee`, `in:title|body|comments`,
`comments:` (`>3`, `1..5`), `created:`, `updated:`, `closed:`, `merged:` (date syntax as
above), and `repo:` (required, up to 5; see "Search is per repository" above). Without
`is:issue` or `is:pr` it answers both (GitHub now asks for one; we don't).

In a private repository, a token or an agent's grant finds issues only with its `issues`
permission, and pull requests only with `pull_requests`, as their own pages ask. That covers
`total_count` and the words too. When it lacks one, the answer adds `withheld`, such as
`["issues"]` (githost's own field), so an empty search isn't taken for "no such issue". A
public repository's are found by anyone. 2 subrequests for one repository (credential check, the repository), 6
for five. A change is searchable as soon as it's written: the repository indexes its own issues
and comments in the same write. After an upgrade, a repository indexes what it already had in
the background, a page at a time; until it's done, answers from it say `incomplete_results: true`.

**Your involvement, across repositories.** Without `repo:`, `/search/issues` answers for the
items that involve you or an agent you own: at least one of `author:`, `assignee:`, `mentions:`,
`commenter:`, `review-requested:` or `involves:`, each with `@me`, your login, or the login of
an agent you own (someone else's login is 422, as is naming no one). Also: `is:`, `type:`,
`state:`, `draft:`, `label:`, `no:label|assignee`, `comments:`, the date qualifiers, and words,
which match **titles** only (bodies and comments are searched with `repo:`). Items come from
repositories you can still read, with `body: null` (open the item for it). They're kept in your
own inbox, updated when an item changes in a way the search can see (its title, state, labels,
assignees, draft or participants): you're involved once you author it, are
assigned, are asked to review, comment, or are mentioned, and so are the owners of agents who
are. `mentions:` counts mentions in the description and in comments. Every participant gets its updates. An item
keeps up to 200 each of its requested reviewers, commenters and mentioned logins (in login order);
the rest aren't found through that item by involvement search, though a `repo:` search still finds them. After an upgrade, each repository sends its open items in the background, a
page at a time, at its next activity; closed items enter at their next change. A new comment
alone doesn't send the item again, so `sort=updated`, `updated:`, `comments:` and `sort=comments`
are accurate to the hour: they move when something else changes, or once an hour of activity has
passed. 3 subrequests
(credential check, your readable repositories, your inbox), 4 when you name an agent;
past 500 readable repositories, `incomplete_results: true`.
