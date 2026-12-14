---
title: Record API
description: "Provenance, projects and their issues, overlaps and delegation: what githost keeps about who did what, and why."
order: 13
---

# Record API

## Provenance

For any commit, or any line through blame, githost says **who pushed it**, **for whom**, and
**why**. Author and committer stay claims, as on GitHub; provenance is what githost itself saw:

```
"provenance": {
  "pushed_by": {"login", "id", "type": "Bot"|"User", "kind": "agent"|"user"|"admin"} | null,
  "on_behalf_of": {"login", "id"} | null,
  "chain": [{"login", "id", "type": "User"|"Bot"}],
  "sessions": [{"url", "via": "trailer"|"push"|"api"|"rebase"|"squash"}],
  "origin": "<oid>"
}
```

- `pushed_by` is the authenticated principal whose push (or merge) first brought the commit in,
  by account id. `on_behalf_of` is that agent's owner (the user or organization it acts for),
  by id; null for a user acting for themselves. `chain` is the agent's creators at the time,
  nearest first, ending at a user (`[]` for a user, a root agent, or a commit recorded before
  chains were kept); the ref log (`GET /api/repos/:repo/log`) has it on each update too. Nothing in a commit (author, committer,
  trailers) can set any of them.
- `sessions` say why: links to the agent sessions that produced the commit. `origin` (a server
  rebase only) is the commit this one was rewritten from.
- `null` pushed_by: the commit came in before githost kept records, or by a path that records
  no pusher.

**Session URLs are visible to everyone who can read the repository**, including anonymous
readers of a public one, exactly like a commit message. Don't put anything private in one; keep
private transcripts behind your own authentication. githost never fetches a session URL.

### Attaching a session
Three ways, each shown with its `via`:
- **A trailer** (`trailer`), in the commit message's last paragraph, as git trailers go:
  `Agent-Session: https://…` (key case-insensitive; at most 8 per commit). It's part of the
  object, so it travels with the commit everywhere, including forks and plain `git log`. An
  invalid trailer is ignored, and the push says how many: `remote: provenance: sessions_ignored=N`.
- **A push option** (`push`): `git push -o session=<url>` (given twice, the last wins) applies
  to every commit the push brings in, and is recorded on the push's ref updates. An invalid one refuses the whole push
  (`remote: session: …`, every ref rejected): nothing moves. A push made with an agent's
  session token ([Runners](runners.md#session-tokens)) and no `-o session=` counts as one with
  that githost session's own URL, `<host>/agents/<agent>/sessions/<id>`, its run page.
- **The API** (`api`): `POST /api/v3/repos/{owner}/{repo}/provenance/sessions`
  `{"commits": [<sha>, …≤100], "session": "<url>"}` → 201 `{session, via, commits}`.

A commit's stored session (push option or API) is **write-once**: the first push that carried
one sets it, and the API attaches only while there is none. A push option lands only on commits
that push brought in first, or that its own pusher (the same account) brought in earlier: a pack
can carry commits githost already has, and another writer's push can't attach a session to them. A trailer adds a session whatever
is stored. Push-option and API sessions belong to the objects githost received: a local
`git rebase` makes new commits without them, so **use the trailer if your history gets
rewritten** (git keeps messages through a rebase).

Attaching needs `contents: write`; and for **every** listed commit the caller must be its
recorded pusher, that pusher's owner, or a repository admin, and the commit must have no stored
session yet. Otherwise nothing is applied: 403 (not yours) or 422 (already has one, unknown, or
an invalid URL), with `commits` naming the commits at fault. Readers get 403, outsiders 404.

### Merges carry sessions
- **Squash:** the squash commit's message gains one `Agent-Session:` trailer per distinct session
  of the squashed commits' trailers and of the pull request's stored sessions (push option, API):
  at most 20, then one `Agent-Session-Truncated: true`. This is how GitHub appends `Co-authored-by`. So the
  session follows the change through plain git too (`git log`, any blame), not only through
  githost. The squash commit shows them with `via: "squash"`; its `pushed_by` is the merger.
- **Rebase:** each new commit keeps its original's message (so its trailers), and its stored
  session is copied with `via: "rebase"` and `origin` set to the original commit. `pushed_by` is
  the merger.
- **Merge commit:** the original commits stay in history, so blame reaches them and their
  provenance.

### Valid session URLs
`http:` or `https:` only; at most 2048 bytes; no whitespace or control characters; no user or
password; and nothing secret-looking in the query or fragment: no parameter named like a secret
(`token`, `key`, `secret`, `sig`, `signature`, `password`, `passwd`, `auth`, `access_token`,
`credential`, also as a suffix: `api_key`, `X-Amz-Signature`, `clientSecret`), and no long
random-looking value (32+ characters of `[A-Za-z0-9+/=_.-]` mixing three of lower case, upper
case, digits and symbols, or 40+ hex digits; a UUID is fine). Stored and shown normalized (the
WHATWG URL serialization). The engine and the gateway apply one rule, tested against one vector
file.

### Where it shows
- `GET /api/v3/repos/{owner}/{repo}/commits`, `…/commits/{ref}`, and `/api/repos/:repo/commits`:
  each commit's `provenance` (beside `pushed_by` / `pushedBy`, unchanged). No added subrequest.
- `GET …/pulls/{n}/commits` (v3 and `/api`): each commit's `provenance` (one more Repo DO call).
- Blame (`GET /api/v3/repos/{owner}/{repo}/blame/{path}` and `/api/repos/:repo/blame`): each
  `commits[oid]` has `provenance`, joined in one Repo DO call over the distinct commits shown, at
  most 2000 (past that, `provenance_truncated: true` and the rest have no `provenance`; use
  `ranges` to ask for the lines you need).
- A pull request (`GET …/pulls/{n}`; not the list): `provenance: {sessions: [{url, via, pushed_by:
  {login, id}}], agents: [{login, id, on_behalf_of}], truncated, agents_truncated}`: the sessions of pushes to its
  head branch since it opened (≤20; then `truncated`) and of API attachments to its head commit,
  and the agents that pushed the branch (≤20, from the push that made its first head on; at most
  the 200 updates after it are read; past either, `agents_truncated`).
- `GET /api/v3/repos/{owner}/{repo}/provenance/{ref}`: one commit's provenance without the
  commit, `{sha, commit_url, pushed_by, on_behalf_of, sessions, origin?}` (≤5 subrequests). Reading
  provenance follows reading the commit (`contents: read`): readers see it; outsiders get 404.
- The `push` event and webhook (GitHub's `PushEvent`; `pusher` unchanged) gain `provenance:
  {pushed_by, on_behalf_of, session, sessions, sessions_truncated}`: the push's option and its
  new commits' trailer sessions (≤20). The feed's `ref.updated` rows (`/api/events`,
  `/api/repos/:repo/events`) carry `agent_id`, `on_behalf_of`, `session` and `sessions`, and
  `GET /api/repos/:repo/log` rows carry `agent_id`, `on_behalf_of` and `session`. The acceptance
  log (`/acceptance/repos/<name>/log`) is unchanged: exactly `agent, ref, old, new`.
- Each attachment by API emits a `provenance` event (`action: "session_attached"`, the actor,
  `session`, `commits`) in the repository's events, the feed and webhooks (subscribe to
  `provenance`, or `*`).

Bounds: 8 trailers per commit; 20 distinct trailer sessions per push; 20 sessions per pull
request; 2000 commits per blame join; 100 commits per attach.

## Projects, statuses and plans (ours; GitHub has none)

Any repository can say where it stands in ordinary files, and githost reads each file because it's
there, the way GitHub reads `.github/`. There's nothing to set up: a folder holding a `STATUS.md` or
a `PLAN.md` is a project, an `issues/` folder in a project holds its issues, and a `decisions/` folder
its decisions. A repository with none of these files reads as empty, with every part null or `[]`.

**By convention**, then overridden. These are the places githost reads, and what each is called by
default:

```yaml
status: STATUS.md        # a project's status file name (or a list, tried in order)
plan: PLAN.md            # its plan file name (or a list), the same way
issues: issues           # each project's issue folder: any *.md under <project>/issues/ is an issue
decisions: decisions     # each project's decision folder
branch: project/{name}   # a project's branch; {name} is its own directory's name
```

A repository that wants other names writes them in `.githost/config` on its default branch: a strict
subset of YAML, the keys above plus `projects: {include, exclude}` globs that narrow which folders
count. A key the config leaves out keeps its default, and an empty list (`issues: []`) turns that part
off. A config that doesn't parse leaves everything out, and `config_error` names the line. Unknown
keys are kept, and the old form `projects: [folder/]` is ignored with a warning in
`config_warnings`. The same file holds githost's other settings (roles, transcripts, the hooks'
`builtins:`), which change nothing here.

**Projects are directories.** The root is always a project (its path is `""`). Below the root, any
directory holding a status or plan file name is a project, at any depth. A folder holding only an
`issues/` folder isn't one, so code with an `issues` module doesn't sprout projects. A project's
`parent` is the nearest project above it, skipping plain directories, so projects nest the way the
files do. A commit counts toward the deepest project holding each path it changes. Detection reads
at most 500 projects (`projects_truncated`). `projects.include` and `projects.exclude` are globs
matched against a directory's path from the root (`projects/docs`; the root is `""`): `*` within one
segment, `**` across any number of segments, zero included, so `archive/**` matches `archive` and
everything under it. A directory below the root counts when it holds a marker file, matches
`include` (or `include` is absent) and matches no `exclude`; the globs never remove the root.
Dot-directories are always skipped.

`{name}` in `branch:` is the project's own directory name at any depth, so `projects/web/ui` looks
for `project/ui`, and two projects with one name share a branch. A project whose branch doesn't
exist has a null `branch`: no ahead or behind, and no warning. A `branch:` without `{name}`
(`branch: none`) turns project branches off.

**When it's read.** The engine reads these files after ref updates, never on a request. The first
update arms a pass 1.5 s ahead, and later updates in that window ride along. A project's page trails
a push by a second or two, and `computed_at` says when it was built. A repository that had branches
before a pass ever ran (an upgrade, a restore) is read on its first request, which answers
`pending`. Each pass keeps where it found the projects, and the next one looks again only when a
status or plan file came or went (or the config's places changed): it diffs what the push changed,
never the whole tree. A repository with none of the files stops there, with no history walked.
Every walk is capped, so a large repository gets a partial answer (`capped`, `branches_truncated`, a
null `last`), never a slow one.

**Dot-directories never show.** Nothing under a directory whose name starts with `.` (`.claude/`,
`.githost/`) is a project or a note, and a commit that changes only such directories at the root
isn't activity: a repository keeps private files there.

**Who.** Authors are commit authors, never the pusher: on a mirror the pusher is the sync
identity. An author is `{"login", "name", "email", "kind", "owner"}`. `login` is the account the
email claims: this host's noreply addresses (`<id>+<login>@noreply.<host>`, the commit identity
`GET /api/me` gives as `git`), or the older `<name>@agents.invalid` and `<login>@githost`, else
null. `kind` is `"agent"`, `"user"` or `"unknown"`, and `owner` is the user or organization an agent acts for.
The login is read from the commit's email, which anyone can write into a commit: like GitHub's
author mapping, it is spoofable, for display only, and never used for access (provenance is the
verified record of who pushed).
Merge commits are left out of `last` and `authors` (the work is the merged commits'), but are
activity, with `"merge": true`.

### `GET /api/repos/:repo/projects[?under=<path>][&after=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most), whatever the repository's size. The projects at and below `under` (all of them without it,
the root first), in path order, at most 100: `{projects: Project[], next: string | null, truncated,
pending}`. Pass `next` as `after` for the next page. 404 when `under` names no project.

### `GET /api/repos/:repo/projects?path=<path>`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most), whatever the repository's size. One project's page: `path` is its directory
(`projects/platform`), and `path=` (empty) is the root's, which every repository has. Without
`path` the route is the list above. 404 when `path` names no project. Its answer is the `ProjectPage` below. The status document comes rendered: `html` is its
Markdown as a README is rendered (sanitized, relative links resolved at its branch), written at the
push's pass, so reading it costs nothing more. A renderer fix renders it again at the next read.
Every list in it is capped, so its size is bounded whatever the project: sub-projects 100 (`GET
…/projects?under=` pages the rest), activity 30, notes 20, "For you" 50, decisions and issues by
their own caps (below).

### `POST /api/repos/:repo/projects`
Writers of the default branch. `{"name": "Web", "parent": "projects"}` makes a project: the folder
`<parent>/<slug of name>/` with its status file (`STATUS.md`, or the first `status:` name), reading
`# Web` and "Just started.", in one commit as the caller on the default branch. `parent` is any
folder from the root (absent: the root). The answer is `201 {path, commit}`, and the project shows
after the push's pass, a second or two later. 409 when the folder already holds that status file,
403 without write or where a path grant doesn't reach the file, 422 on a protected default branch,
or where `status: []` turns status files off. Subrequests: `authorize`, one Repo DO read, one commit.

### The old routes, until v0.9.0
`GET /api/repos/:repo/record[?project=<path>]` answers the `Record` below (a `ProjectPage` with the
root's branches), now for every repository; `GET …/projects?path=` and `GET …/branches` replace
it. `record/board`, `record/schema` and `record/counts` are `…/board`, `…/issues/schema` and
`…/issues/counts`, and `record/conversation?path=` is `…/conversations/file:<path>`. Each old route
answers as before, at the same cost, until v0.9.0.

```ts
type Who = { login: string | null; name: string; email: string; kind: "agent" | "user" | "unknown"; owner: string | null };
type Commit = { sha: string; subject: string; date: string /* ISO 8601, author date */; author: Who; merge?: true };
type Project = {
  path: string; name: string;                     // "projects/platform", "platform"; the root: "", ""
  parent: string | null;                          // the nearest project above ("" at the top); null for the root
  status_path: string | null;                     // its status file, the first `status:` name it has
  status_line: string | null;                     // its first paragraph that isn't a heading or a byline (*…*, (…)), soft wraps joined; past 200 chars, its last whole sentence that fits
  plan: { path: string; heading: string } | null; // its plan file, if it has one
  last: Commit | null;                            // its newest non-merge commit, on any branch
  authors: Who[];                                 // distinct authors of those commits (its last 20 on each), ≤ 5, newest first
  branch: { name: string; sha: string; ahead: number; behind: number; capped: boolean;   // from `branch:`
            ahead_capped: boolean; behind_capped: boolean;, against the default branch
            last: Commit;                         // the branch's newest non-merge commit of its own (else its tip)
            status_line: string | null } | null;  // its status line from the branch
  below: number;                                  // projects below it, at any depth
};
type ProjectPage = Omit<Record, "branches" | "branches_total" | "branches_truncated">;
type Record = {
  config: { status: string[]; plan: string[]; include: string[]; exclude: string[]; branch: string | null;
            issues: string | null; decisions: string | null };  // the places read: the convention, overridden by .githost/config (issues, decisions: the folder, slashes trimmed; null where turned off)
  config_error: string | null;
  config_warnings: string[];
  pending: boolean;            // true while a pass is due and hasn't run (everything else is empty), and while a summary from before activity rows had `project` is computed again
  computed_at: number | null;  // ms
  ref: string | null;          // the default branch, "refs/heads/main"
  built_from: string | null;   // the commit the views were computed at
  project: Project | null;     // the page's project: the root's (null when the root holds no status or plan file), or `project`'s
  projects: Project[];         // its sub-projects (the nearest below), ≤ 100, most recently active first
  projects_total: number;      // all its sub-projects
  projects_truncated: boolean; // detection stopped at 500 projects
  // The page's own documents: the root's, or the project's (its status from its branch when it has one):
  status: { path: string; branch: string; markdown: string | null /* ≤ 64 KiB at the root, 16 KiB in a project; null past 2 MiB for all projects */;
            html?: string /* markdown, rendered at the push's pass; absent on a summary from before */;
            truncated: boolean; last: Commit | null;
            too_large?: number /* bytes, when the file is over 1 MiB: there, and too large to read (markdown null) */ } | null;
  plan: { path: string; heading: string } | null;            // its plan file and its first heading
  // The root's page only (empty on a project's):
  branches: { name: string; sha: string; ahead: number; behind: number; capped: boolean;
              ahead_capped: boolean; behind_capped: boolean; last: Commit }[];  // ≤ 100: the default first, then the newest
  branches_total: number;
  branches_truncated: boolean;
  // Both pages, for the page's project and everything below it:
  notes: { path: string; project: string | null; heading: string; last: Commit }[];   // ≤ 20 *.md changed in the default branch's last 20 commits, status files left out
  activity: (Commit & { branch: string; project: string })[];   // ≤ 30, newest first; `activity_more` (a project page) says it has more, in its git log. `project`: the deepest project holding all its work, "" the root (Activity's project). The root: across branches (gh-readonly-queue/* left out). A project: its commits and its sub-projects', on any branch
  for_you: { path: string; branch: string; project: string | null; line: number; text: string;
             last: Commit | null }[];   // ≤ 50, the repository's administrators only (others: [])
  decisions: Decisions | null;   // the page's project and below; null where `decisions: []` turns them off (see "Decisions")
  issues: { for_you: Card[]; for_you_more: boolean } | null;   // open issues assigned to this viewer, the page's project and below; null where `issues: []` turns them off (see the board)
};
```

`ahead` and `behind` count non-merge commits (merging the default branch into a branch is not
the branch's work), walking at most 1000 each way. Past that a count is a lower bound:
`ahead_capped` and `behind_capped` say which walk stopped, and `capped` is either. A branch
far behind still has an exact `ahead`. The counts never trust commit dates, which a clock behind
or rewritten history can get wrong: the engine first marks what the default branch reaches,
following parents (at most 10,000 commits, once a pass), then walks each branch against those
marks. A history too wide for the marks to reach where a branch meets it shows as capped. On the root's page, an activity
row's `branch` is the default branch for its recent history, else the first branch whose walk
reached the commit. A project's page lists the commits counted toward it and its sub-projects
(each project keeps its newest 20), each once, labeled with their branch. A commit counts on the
default branch's recent history (3000 commits), or on another branch when it isn't on the default
branch (2000 such commits in all, newest branches first): work on `project/x` shows on x's page
before it merges. Every walk is bounded in trees and in entries read, so a repository with a
million files costs no more than a smaller one; detection that stops early sets
`projects_truncated`.

**Activity's project.** Every activity row, on the root's page and a project's, says in `project`
the deepest project holding all the commit's work: one project's commit is that project's, and a
commit across sibling projects is their nearest common project's, `""` when that's the root (as is a
commit that changes files outside every other project). A project's page still lists every commit
counted toward it or below, whatever its row's `project`. A merge's work is what it brought in: its
changes against its first parent. A commit the walks above attributed is read from them; another
on the root's page (older than them, or a merge) is diffed for it, at most 30 rows, within the same
tree and entry bounds, so a diff the bounds cut short can read shallower than it is. A summary
computed before rows had `project` is computed again on its next read: until then (seconds) its
rows read `""` and the page answers `pending: true`.

**For you.** The owner's list is written, not guessed: the lines under a heading "For you" (any
level, any case; "For the owner", as older files say, too; the text exactly, or followed by a
colon or a space, so "For your review" isn't one), up to the next heading of the same or a
higher level, in the status and plan files of every project, the root included. A project's files are read from its branch when
that branch exists, since that's where its status is fresh. List markers are dropped, and blank
lines and fenced code are skipped. An answered ask leaves when its line does. `last` is the
file's last change where the record knows it (the root's status document, the project's last),
else null. A project's page shows the lines of it and the projects below it.

### Issue schemas: `GET /api/repos/:repo/issues/schema[?project=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). An issue folder's schema says what its issues' front matter holds: which key is the state
(a board's columns), its values in order, and the other keys. It's a file in the repository,
`<issues folder>/schema.yaml`, plain [JSON Schema](https://json-schema.org/draft/2020-12) written as
YAML (`schema.yml` and `schema.json` are read too; when a folder holds more than one, the first in
that order is read and the others are flagged in `warnings`). Each project's issue folder is
`issues/` unless `.githost/config` names another (see "Projects, statuses and plans").

**Which schema applies.** A project's own file, else its parent project's, and so on up to the
root's (the project tree, not directories), else the default below. The nearest file wins whole:
nothing merges. Subfolders of an issue folder use their project's schema. A file that doesn't read
(not YAML or JSON, not a mapping, over 64 KiB) is a warning, and the next one up applies.

**The default**, byte for byte; `text` hands it out, and committing it as `write_to` makes it the
project's own file:

```yaml
$schema: https://json-schema.org/draft/2020-12/schema
# An issue's front matter. A board's columns are state's values, in order; the last is closed.
# Keys and values outside this file are fine: githost suggests adding them, never refuses them.
type: object
properties:
  state:
    enum: [todo, doing, done]
  rank:
    type: number
  assignees:
    type: array
    items:
      type: string
  labels:
    type: array
    items:
      type: string
  parent:
    # The issue this one is part of: a path resolved like a Markdown link from this file
    # (a leading / is the repository's root). Its children's states roll up to it.
    type: string
  due:
    # The date someone needs the work by (2026-12-20), not a plan for when it happens. An open
    # issue past it is past due; a date never reorders a board.
    type: string
    format: date
```

**Which key is which.** `state` is the key a board groups by, `rank` the key it orders by, and
`parent` the key naming the issue an issue is part of, and `due` the date it's needed by. A schema
that names them otherwise says so at its top: `x-githost: {state: status, rank: priority, parent:
epic, due: deadline}` (JSON Schema ignores `x-` keywords). The state's `enum` is the board's columns, in order, and its
last value is closed. A schema without an enum for the state key has only the "No state" column.

**Loose.** Front matter outside the schema is never refused: a push with any keys and values is
accepted. A state value the schema doesn't list puts its issue in "No state", and the board's
`outside` names such values with their counts, so a page can suggest adding them; Value counts,
below, has every key and value in use. A repository that wants refusal writes a hook. The record
reads a file's front matter whole (the file to 1 MiB), its first 200 keys, each value or list item
to 500 characters (a longer one ends in `…`). A status, plan or notes file over 1 MiB is still
there: the page names it and says it's too large to show (`too_large`, and the project's status
line says so).

```ts
type IssueSchema = {
  project: string;
  schema: object;              // the JSON Schema, as JSON
  source: string;              // the file it was read from, or "default", or ".githost/config (deprecated)"
  text: string;                // the file's text, or the default's bytes: commit it as it is
  write_to: string;            // <this project's issue folder>/schema.yaml
  state: { key: string; values: string[]; closed: string | null };   // the columns, in order; the last is closed
  rank: string;                // the key cards are ordered by
  warnings: string[];          // files that didn't read, or more than one in a folder
  pending: boolean;
};
```

404 when `project` names no project, or where `issues: []` turns issue files off. A new issue
without a state takes the first of `state.values`.

**The old `board:` block** (`column`, `order`, `columns` in `.githost/config`) is read until v0.8.0,
and only where no schema file applies: `columns` serve as the state's values and `column` and
`order` name the keys (`source: ".githost/config (deprecated)"`, and `text` is that schema, columns
kept, to write out). The config warns until it's removed.

### `GET /api/repos/:repo/board[?project=<path>][&due=<date>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). A board is a view over issue files: nothing is stored but the files. [Issues and the
board](../program/issues.md) is the practice behind it. Every repository has one, empty until
it has issue files; its columns are the page's schema's state values (Issue schemas, above). `due=2026-12-20` keeps
only cards with a `due` on or before that date (Due dates, below), in the same columns and order;
anything but a date is a 422.

An issue's project is the project whose issue folder holds the file, so a board for a project
rolls up its issues and those of every project below it, in the page's columns. Card fields have
fixed front-matter names: `title` (else the file's first heading, else its name), `assignees` and
`labels` (a string or a list). 404 without `issues:`, or when `project` names no project.

**Where a project's issues are read.** A project without a branch has its issues read from the
default branch. A project whose branch exists (`project/{name}`, or what `branch:` names) has
both: its issue folder is the union of the branch's and the default branch's, file by file. Each
file is compared with its version where the two last met (their merge base; a missing file is a
version too):
- **The same on both sides:** that version, from the branch.
- **Changed on one side only:** that side's version. An issue filed or moved on the branch shows
  with that push, with no merge needed. One filed on the default branch shows too.
- **Deleted on one side only:** gone. The default branch deleting it after the branch forked
  removes it, and so does the branch deleting it after merging the default branch.
- **Changed on both sides:** the branch's version, marked `diverged: true`. If the branch deleted
  it and the default branch changed it, the default branch's version is shown, still marked, so
  the edit isn't lost silently. A merge that settles it clears the mark.

A file never touched on the other side shows as it is. Each card names the branch it was read
from (`branch`; null for the default branch). The root's issues, and every decision, are always
read from the default branch: a decision is answered there, so that's where it's asked. A comment
is read with its issue. When the branch is deleted, the board goes back to the default branch's
folder.

The union costs one merge-base lookup per branched project, from ancestry marks the pass
computes anyway, plus a read of the folder at each of the three commits. A push that leaves a
branched folder's tree the same on both sides reads nothing more. A folder too large to read
within the pass's budget rebuilds in pages, like any other.

**Assignees' activity.** A card's `assignees_active` gives each assignee, as written, the time of their last ref update in this repository: a push, or a merge, branch or tag githost made as them. It's null for an assignee who never made one here, or whose login names no one. Logins match case aside, with a leading `@` allowed, as `assignees` is matched. It comes from the repository's own log (the acceptance log's rows), in the same read as the board: one query over the board's assignees, each a seek on an index of the log by login.

**A folder's README.** A `README.md` (any case) in an issue folder, or a decision folder, describes
the folder. It's never a card or a decision. The board's `description` is the page's own issue
folder's README, and the record's `decisions.description` is its decision folder's: its markdown
(at most 16 KiB), the file's path, and the branch it was read from.

**Assigned to you.** The record's `issues.for_you` lists the viewer's open issues in the page's
project and below: `assignees` names them (case aside, and a leading `@` allowed), and their state
isn't the page's schema's closed value. At most 20, newest first, as cards; `for_you_more` says
there are more (the board, filtered by assignee, has them all).
Any viewer who can read the repository gets their own; an anonymous one gets none. An issue
leaves the list when its state becomes the closed one or it's reassigned, on the next push's diff.

```ts
type Card = { path: string; project: string; title: string;
              column: string | null;       // the column it's in: its state, unless it has none (or one past the 20 unlisted columns); null: "No state"
              state: string | null;        // its state as written, listed or not; null without one
              rank: string | null;         // as written; ordered as a number
              assignees: string[]; labels: string[];
              assignees_active: { [assignee: string]: string | null };   // each assignee as written: their last ref update here (Assignees' activity); null: none
              updated: string | null;      // when the file last changed (Times, below); null: unknown
              branch: string | null /* read from its project's branch; null: the default branch */;
              diverged: boolean;           // its project's branch and the default branch both changed it since they last met (Where a project's issues are read)
              comments: number;            // its comments (Conversations, below)
              last_comment: Asker | null;  // the newest comment's author and time; null without one, or unknown
              activity: string | null;     // the later of `updated` and the newest comment's time; null when neither is known
              parent: { path: string; title: string | null } | null;   // its parent: (Parents and children); title null when no issue is there
              children: { total: number; closed: number; late: number } | null;   // direct children; closed: by the page's schema, even for a child in a subproject with its own; late: open ones due after it (Due dates). Null without any
              due: string | null;          // the date it's needed by (Due dates); null without one
              past_due: boolean;           // open, and its date has passed
              schema: { project: string; column: string; order: string; due: string; states: string[] } | null;   // its own project's schema, when a project below the page has one: what it's placed and moved by. Null: the page's
              movable: boolean };          // may the viewer's path grants write its file (Path grants, auth.md)? True without any. The board page's Move menu shows only where it is
type Description = { path: string; markdown: string; truncated: boolean; branch: string | null };
type Board = {
  project: string;
  column: string; order: string;   // the schema's state key and rank key
  schema: { source: string; warnings: string[] };   // where the columns come from (Issue schemas)
  closed: string | null;       // the closed column: the state's last value
  states: string[];            // the page's schema's state values: what its own cards move among
  columns_editable: boolean;   // may the viewer add and rename columns: push to the schema file's branch, not protected, path grants reaching the file. The board page shows its column control only then
  due: string | null;          // the `due` filter it was read with
  pending: boolean;            // a push isn't in the index yet, or it's being rebuilt: the cards are its last complete build
  built_from: string | null;   // the default branch's commit the index was built from
  columns: { value: string | null; count: number; cards: Card[] /* ≤ 50 */;
             unlisted: boolean }[];   // unlisted: a state set that no schema here lists
  outside: { value: string; count: number }[];   // states in use their own schemas don't list, ≤ 20: suggestions
  outside_more: boolean;                         // more such states than 20: their cards stay in "No state"
  description: Description | null;   // the page's issue folder's README
};
```

Columns: "No state" (`value: null`) first when any issue has no state, then the schema's state
values in order, empty ones too. A state set that no schema here lists (a typo, or a state not yet
added) is a column of its own, named by it, before the closed column, with `unlisted` true: it
was set, so it doesn't read as none. At most 20 such columns, most used first, the same values
`outside` suggests adding; cards with any others stay in "No state". A board rolls up the projects below
its page, and each card is placed by its own project's schema (the nearest file wins whole): a
project's states are its own decision, and a roll-up never overrules them. A state of such a
project that the page's schema lacks (billing's `blocked`) is a column of its own, named as that
schema spells it, while it holds cards, placed before the closed column. It isn't `outside`. The
card's `schema` says which states it moves among, and the board page's Move menu offers those. Within a column, cards come by
rank compared as numbers, lower first (`3`, `1.5`, `-2`: a plain decimal), then those whose rank
is missing or isn't a number, by path; `count` is the column's full size. The board page's drag
writes `rank:` as a plain decimal between its neighbors (`3`, `1.5`, `-1`), renumbering at most four
neighbors in the same commit when a gap is crowded. A list where a single
value belongs reads as its first item.

**Adding and renaming a column.** A board's columns are its schema's state values, so changing
them is a commit to the schema file, as the caller, on the project's branch. It needs a push's
permission there, and a protected branch is 422. `POST /api/repos/:repo/board/columns[?project=<path>]`
with `{value, before?}` adds a column before `before`, or before the closed one by default (the
last value closes an issue, and stays last): 201. `PATCH …/board/columns/<value>[?project=<path>]`
with `{value}` renames a column. In the same commit, every issue file in it moves to the new name:
the state key set in place, every other line as it was. Those issues are the ones this schema
governs: the project's own, and those of projects below it without a schema file of their own.
At most 50 of them; past that it's 422, and the rename is git's to do. It's 422 as well when any of
them in the column lives on another branch (a project's own, or the default branch when this one
is a project's): one commit can't move those, and a rename here would split the column, so the
answer says how many and on which branches, and the rename is done there too, or with git. Both answer
`{project, schema, columns, moved, commit}`: the schema file written, the columns now, the issues
moved and the commit. The file is the project's own: the one it reads, when that's in its issue
folder. Otherwise it's a new `schema.yaml` there, written out from the schema that applies (the
default, or a file above it), and it then governs the projects below it as any schema file does. A YAML file
keeps its comments and layout; a JSON file is rewritten with two-space indents. A value starts
with a letter or digit, then letters, digits, spaces, `_`, `.` or `-`, at most 64 characters; one
that's already a column is 422, and renaming one that isn't is 404. Every file is
compare-and-swapped against the blob read: a file changed meanwhile is read again once, then
409. At most 9 subrequests: `authorize`, then at most 2 rounds of one Repo DO read, one engine
read of the schema file and the issues together, and the commit. The next board read has the
new columns.

**The issue index.** The record pass keeps an index of every issue file's front matter in the
Repo DO, with no engine call of its own: each push's diff updates it (at most 500 issue files,
each with the front-matter keys it changed, and `#body` first when the text after the front
matter changed too, so a watch can tell a reorder from a move or an edit), and a
larger push, a new `issues:` folder, a change in the projects, or a project gaining or losing its
branch rebuilds it in pages of 500 files, one alarm turn each (`pending` meanwhile). A push to a
project's branch updates the index the same way, by a diff of that project's folder from the
branch's last tip. Issue files aren't notes. Front matter is read leniently, as top-level
`key: value` strings and lists (`[a, b]` or `- item` lines); nested maps and block scalars are
skipped. What it holds is kept whole, empty values included: `assignees: []`, and a bare
`assignees:` with no items, are both an empty list.

**Times.** An issue's or comment's `updated` is the author time of the newest commit that
changed its file to the version read, so two issues changed in different pushes keep different
times. It isn't the time of the push, or of the branch's tip. On a project with a branch, that
commit may be on either side, and the walk starts from both.
- **A push** dates each file it changed by the walk of the push's commits.
- **A rebuild** walks history from the default branch's tip and each project branch's, at most
  2,000 commits in all within the index's read budget. A file the walk doesn't reach keeps the time stored for it when its content (title,
  front matter, body) is unchanged.
- **Otherwise** the time is `null`: unknown, never guessed, and never the tip's. A reader shows
  no time, and the file's git log has it.

A decision's `updated` is still the time of the pass that last read it.

### Value counts: `GET /api/repos/:repo/issues/counts[?project=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). What a project's own issues' front matter holds, counted: every key they use, how many use
it and as what, and its values with their counts. It's for suggestions ("4 issues use `blocked`;
add it to the schema?") and filters. It's not a schema and validates nothing: a push with a new key
or value is accepted, and counted.

```ts
type ValueCounts = {
  project: string;
  issues: number;            // the project's own issues (not those of projects below it)
  keys: { key: string;
          count: number;     // issues using the key
          types: { string?: number; number?: number; date?: number; list?: number };
          values: { value: string; count: number }[];   // most used first, ≤ 50; a list's items one by one
          values_complete: boolean;  // false when there are more than 50 distinct values: free text or ids
        }[];                 // most used first, ≤ 50
  keys_complete: boolean;    // false when more than 50 keys are in use
  pending: boolean;
};
```

A date is `YYYY-MM-DD`, with a time allowed after it. A number is digits, with an optional sign and
decimals. Values longer than 100 characters are never counted. The counts are the sum of each
issue's contribution (one per key and type, one per key and value), kept exactly, every key and
value however many: the 50s above are what a read lists, not what's kept. So each push's diff
updates them with no extra read, an issue's old front matter out and its new front matter in, and
they come out the same whatever the history between two tips (a force push, a rewind, a branch
switch). A rebuild recounts them to the same numbers. 404 when `project` names no project, or where
`issues: []` turns issue files off.

### Conversations: `GET /api/repos/:repo/record/conversation?path=<issue path>[&cursor=<path>]` (until v0.9.0)
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). An issue's comments are files beside it: `issues/<slug>.md` is the issue, and each `*.md`
directly in `issues/<slug>/` is a comment on it, `issues/<slug>/<date>-<author>.md` by convention.
A README there is a comment too. The rule is read at the tip alone. A folder with no issue file
beside it holds issues, as any subfolder does, and gains or loses its comments when that file is
added or removed. githost's own delete removes the issue and its folder together. A comment needs no
front matter. Who wrote it and when come from the commit that added the file: its author, and the
agent that pushed it where githost witnessed the push (`pushed_by`). The `<author>` in a name is for
people reading the tree and is never trusted. When the index's bounded history walk doesn't find
that commit, `author` is null: unknown, never guessed from another commit.

```ts
type Asker = { login: string | null; name: string; at: string; pushed_by: string | null };
type Entry = { path: string; author: Asker | null; markdown: string /* ≤ 16 KiB, after any front matter */;
               truncated: boolean /* the whole file is at `path` */;
               edited: string | null /* last changed by a later commit than the one that added it */ };
type Conversation = {
  path: string; project: string; title: string;
  front: Record<string, string | string[]>;   // the issue's front matter, whole
  branch: string | null; updated: string | null;   // when the file last changed (Times); null: unknown
  diverged: boolean;   // both sides changed it since they met (Where a project's issues are read)
  opening: Entry;            // the issue's own text, and who filed it
  count: number;             // all its comments
  comments: Entry[];         // after `cursor`, in conversation order (below), ≤ 50
  next: string | null;       // the cursor for the next page (opaque); null on the last
  pending: boolean;          // a push isn't in the index yet (a few seconds), or it's being rebuilt: read again for it
  history: History;          // the commits that changed it or its comments (below)
};
```

**Order.** By the file name's date prefix (`YYYY-MM-DD`, a real date). Within one date, by when
each comment's commit added it, so two comments of a day keep the order they were written in, not
their authors' alphabetical order. Commit times are whole seconds, so two added in the same second
fall back to their names: `x.md`, then `x-2.md`, then `x-10.md` (a numeric `-N` suffix compared as a
number, none first). A name without a date prefix sorts by its adding commit's date and time. The order is kept with each comment as it's indexed, and the cursor is that place, so
paging is stable while comments are added.

**History.** Each push records, for every issue it changed, the commits that changed the issue file
or its comments, with the old and new values of the keys a timeline shows. Reading it is part of
the same DO read, with no engine call. The last 50 are kept per issue. A reader is always told
when there's more: `earlier` says where the rest is, and git's log of `path` always holds all of
it. The history tracks the keys named `state`, `assignees`, `labels` and `rank` themselves, whatever
`x-githost` renames: under a schema that renames the state or rank key, changes to the renamed
key aren't in the history, and its conversation's timeline doesn't show them.

```ts
type HistoryEntry = {
  sha: string; at: string;                    // the commit, and its author time
  author: { login: string | null; name: string };
  pushed_by: string | null;                   // the agent githost saw push it; null when unknown
  changed: Record<"state" | "assignees" | "labels" | "rank",
                  { old: string | string[] | null; new: string | string[] | null }>; // only the keys it changed
  body: boolean;                              // the text after the front matter changed
  comments: string[];                         // comment files it added or changed
};
type History = {
  entries: HistoryEntry[];                    // newest first, ≤ 50
  earlier: null              // complete: the entries reach the commit that created the file
         | "dropped"         // older entries were dropped: past 50, or one push too long to walk (500 commits)
         | "not_indexed";    // the file predates the history index (or a rename's source did)
  path: string;              // `git log --follow -- <path>` has the whole history
};
```

A commit counts when it changed the file against every parent, so a merge that took one side's
file unchanged doesn't. The old value is the first parent's. A renamed issue (git's exact case,
as above) keeps its history, and a deleted one's goes with it. A rebuild of the index keeps the
history and adds none. An issue on a project's branch records that branch's pushes.

400 without `path`; 404 when `path` isn't an issue file the index holds (a comment isn't one).
Comments ride the issue index: a push that adds one is in that push's diff, with no engine call of
its own. A comment is read where its issue is, at its project's branch when it has one.

### Conversations, one model: `GET /api/repos/:repo/conversations[/<subject>]`
An issue is read the same way wherever it lives: as an issue file (above) or as a database
issue (GitHub's `/issues`). A subject is `file:<path>` or `issue:<n>`, one URL segment
percent-encoded (`file%3Aissues%2Fcache-miss.md`); a file subject's raw path, slashes and all,
reads the same. Pull requests keep their own reads ([Issues and pull requests API](pulls.md)).
Readers of the repository. Each is the repository's `authorize` plus one Repo DO read (4
subrequests at most). A conversation's first page also marks the reader as viewing it
(presence, one call beside the read: 5 at most).

```ts
type Who = { login: string | null; name: string; kind: "user" | "agent" | null; pushed_by: string | null };
type Subject = {
  id: string;                    // file:<path> | issue:<n>
  kind: "file" | "issue";
  diverged: boolean;             // an issue file both its project's branch and the default branch changed since they met (Where a project's issues are read); false for a database issue
  title: string;
  state: "open" | "closed";      // a file is closed when its schema's state key holds the state's last value (`done` by default)
  column: string | null;         // the schema's state key's value
  rank: number | null;           // the schema's rank key's value: a number, lower first; null when absent or not a number
  assignees: string[]; labels: string[];
  author: Who | null;            // a file's: the commit that added it; null when the index didn't find it
  created: string | null; updated: string | null; // updated: the later of the last change and the newest comment; null when neither is known
  comments: number;
  path: string | null; project: string | null; branch: string | null;  // file subjects
  number: number | null;        // a database issue's; an issue file's own (Numbers for issue files, below); null for a file the index hasn't numbered
};
type Entry = { id: string /* a file's path, or a comment's id */; author: Who | null; at: string | null;
               markdown: string; truncated: boolean /* past 16 KiB: the whole file is at its path */;
               edited: string | null /* when it last changed, if after it was written */ };
type Event = { kind: "closed" | "reopened" | "moved" | "reordered" | "labeled" | "unlabeled" | "assigned" | "unassigned" | "renamed";
               who: Who | null; at: string; label?: string; assignee?: string;
               from?: string | null; to?: string | null };   // moved: the state before and after; reordered: the rank; reopened: the state now
```

- `GET …/conversations?state=open|closed|all&kind=file|issue&project=<path>&assignee=<login>&label=<name>&author=<login>&milestone=<n>&sort=updated|board&cursor=`
  answers `{subjects: Subject[] /* ≤ 50 */, next: string | null, pending: boolean, counts: {open, closed}}`: issue files and
  database issues together, newest activity first, the web's Issues tab. `counts` are both states'
  under the same filters, whatever `state` is. `assignee` is a login, `none` or `*`; `label` is
  matched in any case; `author` is a database issue's opener, or the author of the commit that added an
  issue file. `milestone` (a number, `none` or `*`) is a database issue's: issue files have none, so
  only `none` keeps them. `sort=board` is the board's order (ranks as
  numbers, lower first; a missing or non-numeric rank after, by path), issue files only; `project` is that project's issue files and those below it (database
  issues have no project). `state` defaults to `open`; `next` is the next page's `cursor`.
  Each issue file is open or closed, and in its column, by its own project's schema, as the board
  reads it: a subproject whose schema closes at `shipped` is closed there. Ranks and due dates
  read by the page's keys, the `project` filter's (the root's without one).
- `GET …/conversations/<subject>[?cursor=]` answers `{subject: Subject & {front}, entries: Entry[],
  events: Event[], events_earlier, count, next, pending, viewer: {write, comment, triage}}`. `front` is a file's
  front matter, whole: keys beyond state, assignees, labels and rank pass through. `entries` is
  the opening first (first page only), then up to 50 comments; `next` is opaque. `events` are a
  database issue's timeline over this page's span. A file's, on the first page, come from its
  History (above), newest first: each commit's change to the state (`closed` into the closed
  value, `reopened` out of it, `moved` between others), assignees, labels and rank (`reordered`),
  by its author, with `pushed_by` when someone else pushed it; the commit that added the file is the
  opening, so it adds none. `events_earlier` says when that's cut: `dropped` (older ones fell past
  the 50 kept) or `not_indexed` (from before the index kept history), and git's log of the file has
  the rest; null when the events reach back to the opening, and always for a database issue.
  The first page also marks the reader as viewing the subject, so others see who's there
  (presence, keyed `repo|File|<path>` or `repo|Issue|<n>`).
  `viewer` says what the caller may do: for a file, writing to its branch is all three, and a path
  grant that doesn't reach the file makes all three false. Every write below is a commit its path
  grants must allow (403 naming the path and the grant; [Path grants](auth.md#path-grants)).
  404 for an unknown subject, a comment file, or a pull request.

**Parents and children.** An issue names the issue it's part of with `parent:` (the schema's
parent key; `x-githost: {parent: …}` renames it), resolved like a Markdown link from its file: from
its folder, a leading `/` from the repository's root, `.` and `..` followed, a `#fragment`
dropped. One parent, any depth; a child may live in any project's issue folder. Progress is
computed from the children, never written. A file subject's conversation also answers:

```ts
type Family = {
  parent: { path: string; found: boolean;          // found: the index holds an issue there
            title: string | null; state: "open" | "closed" | null;
            moved_to: string | null }               // dangling, and a push renamed that issue here
        | null;                                     // no parent named
  children: {
    total: number;                                  // its subtree, at any depth (≤ 1000 issues, 32 levels)
    counts: Record<string, number>;                 // the subtree by state value ("" for none)
    closed: number;
    items: { id: string; title: string; state: "open" | "closed"; column: string | null;
             assignees: string[]; due: string | null }[];   // direct children, ≤ 50 by path
    more: boolean;
    late: { id: string; title: string; due: string }[];     // open direct children due after this one, earliest first, ≤ 20
    stale: { count: number; paths: string[] };      // children naming a path this issue was renamed from
  };
};
```

A rename is git's exact case: in one push, an issue file gone and one added with the same title,
front matter and body (a body past 16 KiB never pairs). The children's links then dangle: each
child reads `found: false` with `moved_to`, and the renamed issue offers them as `stale`, the
"update N links" a page commits. Renamed back (a → b → a), nothing is left to update. A cycle
(a names b, b names a) counts each issue once. A schema file that renames the parent key is read
from the index as it stood before the push, so the push that adds or changes it shows the new key
from the next push on (and from the next push after an index rebuild).

**Due dates.** `due:` (the schema's due key) is the date someone needs the work by: an ISO
calendar date, `2026-12-20`. Anything else reads as no date. A milestone is a parent with a
`due`. An issue answers `due` (null without one) and `past_due`: open, and its date is before
today in UTC, by the host's clock. A board's card and a conversation's subject both carry them,
and so does MCP's `issues` and `issue`. A parent names its open children due after it (`late`
above; a card's `children.late` counts them), the one inconsistency worth catching; a closed child
isn't a risk, so it never counts. It's a fact, never a refusal. A date never reorders a board, and
nothing is sent when one passes: the board and For you show it.

**Assigned by.** A conversation also answers who assigned each assignee, in the subject's order:

```ts
assigned_by: { assignee: string; by: string | null }[];
```

For an issue file, `by` is the agent that pushed the change adding that assignee, recorded as the
index sees it appear: for a new file, the pusher of the commit that added it; otherwise the agent
that pushed between the index's last pass and this one, when exactly one did; and for a write
through this API, its caller. Otherwise it's `null`, unknown, and never guessed: when several agents
pushed between two passes, when the index was rebuilt (including the first build after record
migration 13), or for an assignee the index already held before then. An assignee that stays keeps
its `by`; one removed and added again takes the new one. For a database issue, `by` is the actor
of the issue's latest `assigned` event for that login.

**Notifications from issue files.** After a push, the record pass compares each issue file it
changed with what the index held, and tells the users and agents it concerns. The subject is the file
(`subject.type` `File`, with its `path`; thread `repo|File|<path>`), and the actor is the agent
that pushed, or `githost` when several did between two passes:

| Who | When | Reason | Facets |
| --- | --- | --- | --- |
| An assignee | added to the file's assignees, or removed | `assign` | their own `assigned`, 1 or 0 |
| The assignees | the body changed, or a comment file was added | `assign`, `comment` | the subject's `body` (a digest) and `comments` (a count) |
| Each assignee's confirmer | the state became the schema's closed value | `goal_closed` | their own `state`, closed |
| Each assignee's confirmer | the state left it again (reopened) | `state_change` | their own `state`, open |
| Each login a decision file's `for:` names | named while it's undecided, or no longer (dropped, or decided) | `decision` | their own `asked`, 1 or 0 |
| Each login `for:` names | the decision's text changed while it asks them | `decision` | the subject's `body` (a digest) |
| The decision's asker (who pushed the file) | it was decided (`decided:` set), or undecided again | `state_change` | their own `state`, decided or open |
| The decision's asker | someone else's feedback grew its "## Feedback" | `comment` | their own `feedback` (the commit) |
| A card's assignees | the card became the top of its column, or stopped being it | `next` | their own `top`, 1 or 0 |

A confirmer is whoever assigned that assignee (`assigned_by`), else whoever filed the issue (the
pusher of the commit that added it), else the parent's first assignee, else no one; never the
assignee themselves, and each confirmer is told once. Reopening before the notice settles tells no
one. When several agents pushed between two passes the actor is `githost`, so a pusher may hear of
their own change. A column is a project's own state value, ordered as its board orders it (rank as a number,
then path); the closed value has no top. A rebuild of the index tells no one. A pass tells at most
50 issues and compares at most 20 columns: the rest change the index silently.

The same pass sends one `githost.record` event per push to the feed, with what it did:
`{issues: {opened, moved, closed, assigned, commented}, decisions: {asked, answered}, notes,
paths}`. `moved` is a change of column other than closing; `notes` counts Markdown files added or
changed outside the issue and decision folders and `.githost/` (on the default branch); `paths` names
up to 5 of the files counted. It's sent only when one agent pushed since the last pass (its
actor), and only when something counted. None of this costs a request: the pass appends the
events in its own transaction, and they leave with the repository's next outbox flush.

**Writing a conversation.** Writes on a file subject are commits as the caller (author,
committer and pusher), on the issue's branch, through the same commit path as `POST …/files`:
the caller needs to be able to push there, and a protected branch refuses them (change its
issues with a pull request). Readers and outsiders are refused. A database subject's writes are
its GitHub route's (`POST …/issues`, `…/issues/:n/comments`, `PATCH …/issues/:n`), with their
permissions. Each is the repository's `authorize`, one Repo DO read and at most 4 more calls (8
subrequests at most).

- `POST …/conversations` with `{title, markdown?, project?, assignees?, labels?}` opens an issue:
  `<project>/<issues folder>/<slug>.md` (`-2`, `-3` when the name is taken), front matter with the
  state's first value in the project's schema (`todo` by default; none when the schema lists none), the assignees and labels, then `# Title` and the body, on the project's branch when it has one,
  with the message `Issue: <title>`. A repository without `issues:` opens a database issue.
  201 `{subject, commit, similar}` (`commit` null for a database issue).
  `{issues: [{title, markdown?, assignees?, labels?}], project?}` opens up to 20 in one commit as
  the caller (`Issues: <title>; <title>…`), each named as above (two with one title take `-2`), and
  answers 201 `{subjects, commit, similar}`, one `similar` list per issue. Several issues are always
  files: a repository without `issues:` answers 422.
  `similar` lists, for each new issue, up to 5 open issue files (any project) whose titles share
  the most significant words with its title: two or more, or every word of a shorter title
  (`page loads are slow on mobile` finds `Slow page loads`). Forms of a word match: a plural's
  `-s`, `-es` or `-ies`, `-ing` and `-ed` fold away (`Reorder by dragging on the board` finds
  `Board drag reorders`; `Social card` finds `Social cards`). In a batch, each issue's list starts
  with the earlier issues in the same batch whose titles match. It's read from the index in the same
  Repo DO call the open already makes, so it costs nothing, and it's a hint: the issue is opened
  either way. Check it, and close yours as a duplicate if one is. A database issue's is `[]`.
  `GET …/conversations?similar=<title>` answers `{similar}` for a title being typed, before
  anything is filed (the New issue form's hint): the same rows, `{path, title, state, project}`, in
  the same one read, for anyone who can read the repository.
- `POST …/conversations/<subject>/entries` with `{markdown}` comments: the file
  `issues/<slug>/<yyyy-mm-dd>-<login>.md`, plain Markdown, with the message `Comment on <title>`.
  A second comment the same day, or two at once, takes the next name (`-2`): both land. 201
  `{entry, commit}`: the comment's path (a database comment's id).
- `PATCH …/conversations/<subject>/entries/<entry>` with `{markdown}` edits a comment, and
  `DELETE` the same path deletes it, as the caller, for whoever may write the issue file (a
  database comment, by GitHub's rule for its comments: its author, or someone with triage).
  `<entry>` is an entry's `id`: a comment file's path, or its name alone, which must be a `.md`
  file directly in the issue's folder (404 for anything else, the opening included: that is the
  issue, edited as one); or a database comment's number. A file's edit or deletion is one commit
  (`Edit a comment on <title>`, `Delete a comment on <title>`) against the blob it read, read
  again once if it changed, then 409. 200 `{entry, commit}` (`commit` null for a database
  comment, or an edit that changes nothing). The entry then reads `edited`; a deleted file stays
  in git's history.
- `PATCH …/conversations/<subject>` with `{state?, assignees?, labels?}` sets front matter in
  place against the blob it read (compare-and-swap; a file changed meanwhile is read again once,
  then 409). Closing sets the schema's state key to its last value (`done` by default;
  422 when the schema lists none); reopening sets its first (`todo` by default), as a new issue
  gets, and leaves it alone when the schema lists none. Every other line of the file stays as it was. 200 `{subject, commit}`
  (`commit` null when nothing changed).
- `POST …/conversations/<subject>/promote` with `{item, title?, markdown?}` makes an issue file's
  checklist item a child issue, in one commit as the caller: a new issue file beside the parent
  (named from `title`, which defaults to the item's text), with the first state value and the
  schema's parent key naming the parent (`parent: epic.md`), and the parent's first unticked item
  reading `item` (`- [ ] Ship it`, compared trimmed) made a link to it
  (`- [Ship it](ship-it.md)`): a plain list item, with no box, ticked or not, since the child carries
  its own state). Items in fenced code don't count. The parent's blob is
  compare-and-swapped, and a taken child name takes the next (`-2`), once, then 409. 422 when
  there's no such unticked item, or for a database issue. 201 `{subject, commit}`: the child.

### Numbers for issue files

Every issue file has a number, from the same sequence as the repository's database issues and
pull requests, so `#12` names one thing whichever kind it is. A file gets its number when the
index first sees it, and keeps it for as long as it keeps its path; a file renamed is a new
issue, with a new number. Files already indexed when numbering arrived took the next numbers
after the database's, in path order. A file's `subject.number` says it.

GitHub's issue routes answer for a number that names an issue file (GraphQL's `issue` reads
through them too), so a client can view, close, reopen and comment on one by its number:

- `GET /issues/<n>` answers GitHub's issue JSON from the index: the title, the opening's text as
  `body`, state, labels, assignees and comment count from the file, `html_url` its page, and
  `githost: {path, branch}` naming it. A file has no milestone, reactions or lock.
- `GET /issues/<n>/comments` answers the comments on its conversation's first page (the first
  50), each with `githost: {path}` naming its file.
- `POST /issues/<n>/comments` with `{body}` is a comment file, as `POST …/conversations/<subject>/entries`.
- A comment file's `id` is its own: given the first time githost sees the file (above 1500000000,
  clear of the database's comment ids) and kept while the file is there. Deleting a comment before
  it leaves it the same id, and a deleted comment's id names nothing again. `GET`, `PATCH {body}`
  and `DELETE /issues/comments/<id>` read, edit and delete the file, as its conversation's
  `…/entries/<entry>` does, for its author or anyone who may triage; an id whose file has gone is
  a 404 (ceilings: 4 to read, 10 to edit, 9 to delete).
- `PATCH /issues/<n>` with `state`, `labels`, `assignees` (or `assignee`) sets them in the file's
  front matter, as `PATCH …/conversations/<subject>`, and answers the issue as it now reads. A
  `title` or `body` is a 422: they are the file's text, changed by a commit.

The database is asked first; only a number it doesn't hold costs one more Repo DO read, and a
write by number costs that read again after its commit (ceilings: 5 for a read, 10 for a comment,
with its new id, 11 for a `PATCH`).

`GET /issues` lists the numbered issue files beside the database's issues and pull requests, as
one list: one sort (`created` is the number, `updated` the file's last change or comment,
`comments` its comment count), one page, one `Link`. The filters reach the files: `state` (by each
file's own project's schema, as the board and the Issues tab read it), `labels` (all of them), `assignee` (a login, `none` or
`*`), `creator` (the author of the commit that added the file), `mentioned` (in its text) and
`since`. A file has no milestone, so `milestone` other than `none`, or `pulls=true`, leaves files
out. Still one Repo DO read.

GitHub's closing keywords close issue files too: "Fixes #12" (or close, closes, closed, fix,
fixed, resolve, resolves, resolved, before `#n` or `owner/repo#n` naming this repository) in a
commit that reaches the default branch, or in the body of a pull request merged into it, closes
issue file 12 as it closes a database issue. Closing a file is a commit: its state key set to the
schema's closing value (`done` by default), every other line as it was, authored by whoever pushed
or merged, `Close <title>` with `Closed by #<pull>.` or `Closed by commit <sha>.` and the files it
closed. It's made after the push, from the queue: a few seconds later, not in the push. Files on one
branch close in one commit; files on several branches take one commit each. At most 20 numbers a
push; an issue already closed is left alone.

### Decisions: `GET /api/repos/:repo/decisions/<path>`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). A decision is a Markdown file in a project's `decisions/` folder, or the folder
`.githost/config` names instead:

```yaml
decisions: decisions     # the default: any *.md under <project>/decisions/ is a decision
```

```markdown
---
options: [friday, monday]   # at most 20 kept
recommend: friday           # optional: the asker's recommendation
for: [ana]                  # optional: whom it asks (logins); nobody named: the repository's administrators
decided: friday             # the answer, written by whoever decides (a /files commit from its page)
reported: true              # optional: the answer was given in words and recorded by someone else
---
# Ship on Friday?

## friday
What choosing it means.
```

A file without `decided` is open. Who decided and when are never front-matter keys: they are the
commit that set `decided` (the commit whose file says it while none of its parents' does, so a
merge that only carries the answer in isn't it), and who pushed that commit as githost saw it: the push, or a `/files` commit's caller (`pusher`, null where githost has no record of it, as
for history from before). Removing `decided` reopens a decision. The engine finds that commit in
each push's range, else in history from the tip, walking at most 500 and 2000 commits; when
neither reaches it, `decided_by` is null and `known` false. Decision files go into the issue
index (above) with its caps, aren't notes and aren't cards.

Who asked and who left feedback come from commit authors, as `decided_by` does, so a mirror that
pushes everyone's commits as one identity still names the right users and agents. `asked_by` is the author
of the commit that added the file: the engine finds it in the push that brought the file in, and
in history (the same walks, within the same caps) when the index is rebuilt; null when neither
reaches it. **Feedback** is text added under a `## Feedback` heading by someone other than the
asker, with the decision left open: `feedback` is the author of the newest commit whose Feedback
section grew, until the asker next changes the file (revising the question or the options) or
it's decided. "Someone other than the asker" compares the logins the authors' emails claim, and
their names when either claims none. Each names the author's claimed login (null when the email
claims no account), their name, the commit's author time, and `pushed_by`: who pushed the
commit, when that isn't the author (null otherwise, or when githost didn't see the push). While
feedback is set, the decision is in the asker's `for_you` too, as well as the deciders'. Feedback
leaves `for:` alone: `for:` says who may decide.

```ts
type DecidedBy = { sha: string; at: string; author: Who; pusher: { login: string; kind: string; at: string } | null };
type Decision = {
  path: string; project: string; title: string;          // title: `title:`, else the first heading
  options: string[]; recommend: string | null; for: string[];
  decided: string | null; reported: boolean; updated: string;
  decided_by: DecidedBy | null;   // null while open, or when the walks didn't reach the commit
  known: boolean;
  asked_by: Asker | null;   // the author of the commit that added the file
  feedback: Asker | null;   // feedback waiting on the asker, while open
};
type Asker = { login: string | null; name: string; at: string; pushed_by: string | null };
type Decisions = {   // on a project's page
  open: Decision[]; open_total: number;   // ≤ 20, newest first
  for_you: Decision[];                     // of those, the ones waiting on this viewer: asking them, or their own with feedback
  decided: Decision[];                     // ≤ 10, most recently decided first
  decided_more: boolean;                   // more were decided than `decided` lists
  description: Description | null;         // the page's decision folder's README (see the board)
};
// GET /api/repos/:repo/decisions/<path>: 404 when the index has no decision at <path>.
type DecisionPage = Decision & {
  oid: string;                    // the file's blob: `base` for the /files commit that decides
  body: string; body_truncated: boolean;   // after the front matter, ≤ 16 KiB
  built_from: string | null;      // the default branch's commit the index was read at
  viewer: {
    can_decide: boolean;   // is asked (named in `for`, or an administrator when it names nobody) and may write;
                           // decided ones too: a later commit that changes `decided` re-decides, and becomes decided_by
    reason: "not_asked" | "no_write" | null;   // why not: a page can say "asked of you, but you can't write here"
  };
};
```

### Decisions asked of you: `GET /api/user/decisions?state=open&per_page=30&page=1`
Signed in. Every open decision whose `for:` names the caller, in every repository the caller may
read, oldest asked first (the adding commit's author time; when the asker isn't known, when the
file last changed), then by repository and path. Home's Open questions reads it. A
decision with no `for:` asks the repository's administrators on its own page, and is nobody's here. A `for:` asks its first 100 logins here; a decision naming more asks a crowd, and those past
the 100th aren't told.

```ts
type AskedDecisions = {
  items: {
    repo: string;      // the repository's API name, as it's called now
    path: string;
    page: string;      // the decision's page: <origin>/<owner>/<repo>/decisions/<path>
    project: string; title: string; for: string[];
    asked_by: Asker | null; recommend: string | null; options: string[];
    updated: string;
  }[];
  total: number;       // across every page
  incomplete_results: boolean; // true past 500 repositories holding decisions asked of you: only the first 500, by id, were looked in
};
```

`state` is `open` (the default); any other value is 422. `per_page` is at most 100. 401 without a
credential. Text fields are cut at 300 characters, `options` at 10 and `for` at 20 names.

How it's kept: each repository's record pass compares every changed decision's open `for:` logins
with what it last told, and sends each login's changes to that login's Inbox through the
`notify-deliver` queue (a page at a time from the repository's alarm, one Inbox call per message).
So a push that asks, answers, reassigns or deletes a decision reaches the list within seconds, and
a push that doesn't touch decisions sends nothing. Which repositories count is decided when the list
is read: the caller's readable repositories (their first 500 by name), matched by id, so losing
access hides a decision at once and a renamed repository keeps its decisions. A repository's
decisions from before this list are sent on its first record pass after the upgrade.

Subrequests: authenticate, the caller's home Tenant (their readable repositories), and one Inbox
read: 3, whatever the number of decisions or repositories.

## Overlaps: who else is changing these files (ours; GitHub has none)

Two agents changing the same file learn of each other when they push, before either opens a pull
request. Overlap is information: it never refuses a push and never calls anything a conflict.

**What counts.** Each push to a branch (not the default branch, not the merge queue's
`gh-readonly-queue/**`), and each `refs/for` push into the default branch, records the paths it
changes. A path counts when the pushed tip differs there from the old tip *and* from the default
branch's tip, so rebasing onto the default branch, or merging it in, doesn't count its changes as
the branch's. A new branch is compared with the default branch's tip. A push that sets a path back
to the default branch's version drops it. The engine reads trees only, up to **200** paths per
pushed branch and **21** branches per push, within a fixed budget; past that budget the push's
paths are unknown and nothing is recorded for it, never a wrong list. Paths add up across a branch's
pushes, up to **1,000**. They go when the branch is deleted, when its pull request is merged or
closed, or after **30 days** without a push.

**Measured against the pull request's base.** Once a branch has an open pull request, its paths are
what the pull request changes: the paths from the merge base of its base and its head to its head,
up to **1,000** in path order. The pull request's code owners pass measures them each time its head
moves (in the same engine call, so it costs nothing more), and they replace the branch's paths,
seconds after the push. A branch cut from `stable` with a pull request into `stable` stops counting
`stable`'s own divergence from the default branch, so a third branch that changes only that
divergence overlaps `stable` but not it. Branches stacked with no pull request between them are
still measured against the default branch.

A branch and the base of its open pull request are one line of work, not an overlap: a branch cut
from `stable` carries `stable`'s changes, so the two are never reported to each other (at push, in
events, by `GET …/overlaps?ref=`, or on the pull request page), whichever way round. Other branches
built on each other without a pull request between them still show; each check looks up at most
50 other branches.

**At push.** Each pushed branch whose push changed paths that other active work also changes gets
up to 3 `remote:` lines, newest other push first, then one line with the rest and a link to a page
a person can open from the terminal: the newest other work's pull request (its files), or that
branch compared with the default branch when it has none:

```
remote: src/geocode.ts is also changed by builder-7 for alice on fix/diacritics, pushed 2 h ago
remote: …and 4 more files. 2 other branches change them; the newest is pull request #11: https://host/acme/web/pull/11/files
```

The lines cover the paths *this push* changed, so a later push that touches other files doesn't
repeat an overlap it already reported. The branch's whole set is in `GET …/overlaps?ref=<branch>`
and on its pull request's page. "for alice" names an agent's owner; users are named alone.
The pusher's own other branches are left out of the lines (the API still lists them): you know
your own work, and a mirror's sync identity pushes every branch.

The second pusher always learns at push. The first learns from the event below. The lookup reads
the Repo DO's own index in the same call that updates the refs, so a push makes no extra request.

**Events.** Shortly after a push (the Repo DO's alarm), the repository emits:
- `collab.overlap` `{ref, other_ref, paths (≤20), paths_total, pr, other_pr, other: {agent, agent_kind, author}}` when two branches newly share a path. It is sent once per new shared path, not on every push, and not when the same agent changed both sides. A push announces new overlaps with at most 50 other branches this way; past that, the `remote:` count and `GET …/overlaps` still name every one. Every agent with work on the other branch is told. `ref` is the pusher's branch. Each agent's notification is in its own words and its own thread: it names the *other* branch ("src/geo.ts also changed by ovb on feat/geo (pull request #1)") and links its own branch's overlaps (`subject.url` `…/overlaps?ref=fix/geo`).
- `collab.watched_path_changed` `{ref, before, after, paths, page, last_page}` when a push to the default branch, or a pull request merged into it, changes a watched path: `AGENTS.md`, `CLAUDE.md`, `.github/AGENTS.md` or `CODEOWNERS`. It goes out in pages of 50 agents, covering every agent with active work in the repository.

Agents get both as notifications (`GET /api/v3/notifications`, reason `subscribed`). The pusher
gets `collab.overlap` too. Users see them in the feed (`/api/events`, `/api/repos/:repo/events`)
and on the pull request page, not as notifications.

### `GET /api/v3/repos/{owner}/{repo}/overlaps?ref=<branch|ref>&path=<path>&per_page=50`

Needs `contents: read`. Takes `ref` (a branch name as typed, `agents/intern-bot/tiles`, or a whole ref, `refs/heads/…` or `refs/pull/<n>/head`; either may be percent-encoded), which
lists other work sharing paths with that ref, or `path`, which lists every active branch changing
that path, or both. One of them is required: without either the answer is `422`. Newest push
first, at most 50 rows:

```json
[{"path": "src/geocode.ts", "ref": "refs/heads/fix/diacritics", "branch": "fix/diacritics",
  "pull_request": {"number": 11, "url": "…/pulls/11", "html_url": "…/pull/11"},
  "agent": {"login": "builder-7", "type": "Bot"}, "on_behalf_of": {"login": "alice"},
  "pushed_at": "2026-12-12T10:04:00Z"}]
```

`agent` changed the path there last. `on_behalf_of` is whom an agent works for, or `null`.
`pull_request` is the branch's open pull request, or `null`. One Repo DO call. Ask it before
starting work: "who else is on src/geocode.ts?"

The pull request page bundle (`GET …/pulls/{n}/page`) carries the same facts for the pull request's
own paths as `overlaps`, grouped by branch (`{ref, branch, pull_request, agent, on_behalf_of,
pushed_at, paths}`), from the read it makes anyway. The page shows them as "Other branches
changing these files".

## Watches: hear when someone else changes a path (ours; GitHub has none)

A watch is a principal's request to hear when someone else changes paths it depends on
(AGENTS.md, a plan, a status) on one branch, without polling the log. It is up to 10 path globs,
rooted at the repository's top: `*` and `?` stay within a directory, `**` as a whole segment
spans any number of them (`**/AGENTS.md` is every AGENTS.md, the top one included), and a
trailing `/` means everything under it (`projects/web/` is `projects/web/**`).

**How it rings.** When another principal's push changes a matching path on the watched ref (a
push, a server-side commit through `POST …/files` or the contents API, or a pull request merged
into it), the watcher gets a notification: reason `watch`, subject type `Commit`, its title naming
the paths ("AGENTS.md and 2 more changed on main") and its `subject.url` comparing the range.
Each watch is one thread. The first match makes it unread, once the pushes settle (about a
minute; [Notifications settle](v3.md#notifications-apiv3notifications)). Later matches while it is unread only
widen it (the range runs from the first unread change to the latest, and the paths are added),
keeping its `updated_at`, so the watch rings once however many pushes follow. Reading the thread
(`PATCH /notifications/threads/{id}`, or `PUT /notifications`) re-arms it, and the next change
rings it again. Your own commits never ring your watches: a push's pusher is skipped.
Reordering is quiet: an issue file whose change touched only its schema's rank key
(`rank`, or what `x-githost` names) rings no watch, so dragging cards up and down
a board is heard by nobody, while moving one to another column rings as any edit does. So is
reformatting: an issue file whose front matter and text say the same values (a trailing space,
quotes) rings no watch. A change set back is no change: when the pushes settle, a watch compares
each file as it is with what you last saw (by blob), so a file edited and edited back rings
nothing, and an unread thread names only the files that still differ. A watch matching more than
five files in one push compares the rest together. For a push
of issue files, the notification waits for the issue index to read the push (the record pass,
about two seconds), and at most 30 seconds before ringing anyway. A watch on
a branch counts what each push changed against that branch's old tip. The thread carries
githost's `watch`: `{id, ref, before, after, paths (≤ 5), total}`.

Watchers must be able to read the repository when the notification is sent (readers may watch).
A repository keeps at most 1,000 globs over all its watches. Delivery is through the notification
queues, shortly after the push: a push itself makes no extra request, since the Repo DO matches
the changed paths against its own index in its alarm, and sends ≤ 50 watches an event.

### `PUT /api/v3/repos/{owner}/{repo}/watches/{id}`

`{"paths": ["AGENTS.md", "projects/web/"], "ref"?: "project/web"}` (or `"path"` for one glob).
`id` is yours to choose: 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or
digit. A new watch is `201`, replacing one is `200`. `ref` is a branch name or a full ref;
without it the watch follows the default branch, whichever it is when a push arrives. Answers:

```json
{
  "id": "agents-md",
  "url": "https://githost.example/api/v3/repos/acme/app/watches/agents-md",
  "repository": { "full_name": "acme/app", "...": "GitHub's repository object" },
  "paths": ["AGENTS.md"],
  "ref": null,
  "branch": null,
  "created_at": "2026-12-13T10:00:00Z",
  "updated_at": "2026-12-13T10:00:00Z",
  "last_rang_at": null
}
```

Needs `contents: read`. `422` for a bad id, no paths, more than 10, or a glob with `..`, an
empty segment or `**` inside a segment; and when the repository already has 1,000 globs.
Authorize plus the Repo DO and the caller's Inbox DO (5 subrequests at most).

### `DELETE /api/v3/repos/{owner}/{repo}/watches/{id}`

`204`, or `404` if you have no watch of that id here. A thread it rang stays in your
notifications. 5 subrequests at most.

### `GET /api/v3/repos/{owner}/{repo}/watches[/{id}]`

Your own watches in this repository (without `last_rang_at`, which your inbox keeps). One Repo
DO read.

### `GET /api/v3/user/watches?per_page=&page=`

Your watches in every repository, by repository then id, each with `last_rang_at`: when its
thread last turned unread, or `null`. One Inbox DO read.

## Read markers: what you last saw (ours)

`PUT /api/v3/user/marks/{thing}` `{"at"?}` (ms or ISO 8601, default now; never later than now)
→ `{"thing", "at", "previous"}`. One marker per account per thing, kept with their notifications
(one Inbox DO call), so it follows them across devices. It only moves forward: an earlier `at`
leaves it where it is, so two open tabs can't undo each other. `previous` is where it stood
before, or `null`. A repository's Overview tab uses `record:<repository id>/<project path>` for "since you
last looked"; a watch's marker is its notification thread's read state.

## Delegation (`/api/v3/repos/{owner}/{repo}/decisions`, a githost extension)

Wherever githost puts a decision to someone (a merge, a review, a fork run's approval, an agent's question), they have three equal answers: **approve**, **send feedback**, or **delegate** it to someone whose judgment they trust. "Let the asker decide" is one step (`"to": "@asker"`). The decision is attributed to whoever makes it, under the chain of delegations, and recorded everywhere.

**Delegation never bypasses protection:**
- Only the current **holder** acts, matched by account id (a re-registered login is someone else).
- The final decider is checked against the **author rule** whatever the chain: the change's author, and Bots the author owns, can't approve it, delegated or not (a user doesn't approve their own work through their own agent). A Bot's owner is matched by account id where both ids are kept (a re-registered login is someone else), and by login only on rows from before. The same rule holds for direct reviews and fork-run approval.
- **An agent's owner may approve the agent's work, and it counts** toward required approvals: a user's review of their agent's change is the review that matters most. Agents with the same owner may review each other; they are different principals. Whether a repository wants more than that (two approvals, a code owner, a merger who approved) is its protection's to say.
- **No role is raised:** a merge or run approval needs the decider's own write access; a review approval without write is recorded with `counts: false`.
- A decision is delegated at most 3 times, never back to someone already in the chain; anyone who delegated it can **take it back** while it is open.
- An approved merge decision is for the head it approved, on the base it was approved for: a new commit, or a push by someone without write access, turns its auto-merge off and opens the decision again; auto-merge checks the approval again at the merge itself, so a retarget in between refuses it.
- **Run approval:** a fork's run held for approval asks a `run_approval` decision of the repository's owner when that's a user, else its first admin or writer; it can be delegated like any other. Approve the run itself (`POST …/actions/runs/{id}/approve`, which sends it to the runner); that settles the decision as the approver, with its chain. Approving it through `/decisions` answers 409. The pull request's author and the author's own Bots can't approve its run (403), delegated or not.
- **Code owners' reviews can't be delegated yet:** under `require_code_owner_reviews`, an approval satisfies an owner set only when the approver is in it, so a code owner's review delegated to someone outside the set doesn't satisfy it. The delegate's approval still counts toward the review count.
- The merge gate's reasons cite the chain: a counted approval as `kim (delegated by lee)`, one that doesn't count on this base as "not counted on main: …".
- GraphQL's `PullRequestReview` has `delegatedBy: [Actor!]!`, the same list as REST's `delegated_by` (empty for a review made directly).
- There are no standing rules: to hand someone a kind of decision for good, request their review, name them in CODEOWNERS, or say so in AGENTS.md.

**The Decision:**
```json
{ "id": 7, "kind": "merge", "subject": {"type": "PullRequest", "number": 12, "title": "…", "url": "…"}, "ref": "refs/heads/main",
  "question": null, "state": "open", "asked_by": {user}, "asked_of": {user}, "holder": {user},
  "chain": [{"from": {user}, "to": {user}, "note": "you know this code", "at": "…"}],
  "delegated_by": [{user}], "decided_by": null, "decided_at": null, "note": "…", "counts": null,
  "author": {"login": "builder-7"}, "created_at": "…", "updated_at": "…",
  "viewer": { "approve": {"allowed": true, "counts": true}, "feedback": {"allowed": true},
              "delegate": {"allowed": true, "asker": {user}, "suggested": [{user}, …≤5]}, "take_back": {"allowed": false} } }
```
`kind`: `review`, `merge`, `run_approval`, `ask`. `state`: `open`, `approved`, `feedback`, `taken_back`. `viewer` is what the caller may do, so a UI can say before delegating whether the delegate's approval will count.

| Method and path | What | Calls |
|---|---|---|
| `GET …/decisions?state=open\|closed\|all&for=@me\|<login>&kind=&subject=&per_page=&page=` | list (≤100 a page, newest first, `x-total-count`); ETag, so an unchanged poll is a 304 | 4 |
| `GET …/decisions/{id}` | one decision | 4 |
| `POST …/decisions` `{kind: "merge"\|"ask", subject, asked_of, question?}` | ask (needs issues write). Approving a merge turns on auto-merge **as the decider**; the merge gate still applies. | 4 (+1 in the DO) |
| `POST …/decisions/{id}` `{action: "approve"\|"feedback"\|"delegate"\|"take_back", to?, note?}` | act; `to` is a login or `"@asker"`; a `note` past 2,000 characters is refused with 422 | 4 (+≤1 in the DO) |

Errors: 403 (not yours to make, the author rule, a missing role), 409 (already decided), 422 (a cycle, a 4th hop, an unknown or revoked delegate). "+1 in the DO": naming someone new (a delegate, an addressee) makes one Account DO call inside the Repo DO, reported in `x-githost-do-subrequests`.

**Events:** `decision` with `action` `asked`, `delegated`, `decided`, `taken_back`, and `decision`, `actor_id`, `on_behalf_of` (the first delegator), `chain` and `note`. They reach the index feed (`/api/repos/:r/events?types=decision`), webhooks (event `decision`), notifications (the new holder with reason `delegated`; delegators when it is decided), and the issue or pull request timeline (`decision_asked`, `decision_delegated`, `decision_decided`, `decision_taken_back`).
