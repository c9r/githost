---
title: Projects
description: "Projects, statuses and plans, found by convention in every repository: the list, a project's page, and making one."
order: 14
---

# Projects API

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

## `GET /api/repos/:owner/:repo/projects[?under=<path>][&after=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most), whatever the repository's size. The projects at and below `under` (all of them without it,
the root first), in path order, at most 100: `{projects: Project[], next: string | null, truncated,
pending}`. Pass `next` as `after` for the next page. 404 when `under` names no project.

## `GET /api/repos/:owner/:repo/projects?path=<path>`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most), whatever the repository's size. One project's page: `path` is its directory
(`projects/platform`), and `path=` (empty) is the root's, which every repository has. Without
`path` the route is the list above. 404 when `path` names no project. Its answer is the `ProjectPage` below. The status document comes rendered: `html` is its
Markdown as a README is rendered (sanitized, relative links resolved at its branch), written at the
push's pass, so reading it costs nothing more. A renderer fix renders it again at the next read.
Every list in it is capped, so its size is bounded whatever the project: sub-projects 100 (`GET
…/projects?under=` pages the rest), activity 30, notes 20, "For you" 50, decisions and issues by
their own caps (below).

## `POST /api/repos/:owner/:repo/projects`
Writers of the default branch. `{"name": "Web", "parent": "projects"}` makes a project: the folder
`<parent>/<slug of name>/` with its status file (`STATUS.md`, or the first `status:` name), reading
`# Web` and "Just started.", in one commit as the caller on the default branch. `parent` is any
folder from the root (absent: the root). The answer is `201 {path, commit}`, and the project shows
after the push's pass, a second or two later. 409 when the folder already holds that status file,
403 without write or where a path grant doesn't reach the file, 422 on a protected default branch,
or where `status: []` turns status files off. Subrequests: `authorize`, one Repo DO read, one commit.

## The old routes, until v0.9.0
`GET /api/repos/:owner/:repo/record[?project=<path>]` answers the `Record` below (a `ProjectPage` with the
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
