---
title: Issue files
description: "Issues kept as files in a project's issues/ folder: schema, board, counts, conversations and numbers."
order: 15
---

# Issue files API

Issues as files in a project's `issues/` folder, read by convention in every repository: their
schema, the board, value counts, their conversations and their numbers. GitHub's own issue routes serve
them too ([Pulls, issues and reviews](pulls.md)). Projects are on [Projects API](projects.md).

## Issue files (ours; GitHub's issue routes serve them too)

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
    # The issue this one is part of: a path resolved like a Markdown link from this file, or
    # when nothing is there, from the repository's top (a leading / is always the top). Its
    # children's states roll up to it.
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
  columns_editable: boolean;   // may the viewer add, edit and delete columns: push to the schema file's branch, not protected, path grants reaching the file. The board page shows its column control only then
  due: string | null;          // the `due` filter it was read with
  pending: boolean;            // a push isn't in the index yet, or it's being rebuilt: the cards are its last complete build
  built_from: string | null;   // the default branch's commit the index was built from
  columns: { value: string | null; count: number; cards: Card[] /* ≤ 50 */;
             unlisted: boolean;   // a state set that no schema here lists
             color: ColumnColor | null; description: string | null; limit: number | null }[];   // the page's schema's x-columns (Column details); null for the others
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

**Column details.** Beside the state's `enum`, a schema may say what each column is: its color,
a line on what it holds, and how many issues it should hold at most. JSON Schema ignores `x-`
keywords, so they're `x-columns`, by value:

```yaml
  state:
    enum: [todo, doing, review, done]
    x-columns:
      doing: {color: blue, description: Someone's on it, limit: 5}
```

`color` is one of `gray`, `blue`, `green`, `yellow`, `orange`, `red`, `pink`, `purple`; the page
draws each in both themes. `description` is one line, at most 200 characters. `limit` is a whole
number from 1 to 10000; it never refuses a card, and the board shows a column over it. What
doesn't read is left out, and a value without any details has none.

**Adding, editing and deleting a column.** A board's columns are its schema's state values, so changing
them is a commit to the schema file, as the caller, on the project's branch. It needs a push's
permission there, and a protected branch is 422. `POST /api/repos/:repo/board/columns[?project=<path>]`
with `{value, before?}` adds a column before `before`, or before the closed one by default (the
last value closes an issue, and stays last): 201. `PATCH …/board/columns/<value>[?project=<path>]`
with any of `{value, color, description, limit}` edits a column: `null` clears a detail, and
one left out stays as it is. A `value` renames it, its details going with it. In the same commit, every issue file in it moves to the new name:
the state key set in place, every other line as it was. Those issues are the ones this schema
governs: the project's own, and those of projects below it without a schema file of their own.
At most 50 of them; past that it's 422, and the rename is git's to do. It's 422 as well when any of
them in the column lives on another branch (a project's own, or the default branch when this one
is a project's): one commit can't move those, and a rename here would split the column, so the
answer says how many and on which branches, and the rename is done there too, or with git. `DELETE …/board/columns/<value>[?project=<path>]` deletes a column, its details with it: only one
no issue is in, on any branch (move them first; 422 says how many), and never the closed one,
which stays last (422). Each
answers `{project, schema, columns, moved, commit}`: the schema file written, the columns now, the issues
moved and the commit. The file is the project's own: the one it reads, when that's in its issue
folder. Otherwise it's a new `schema.yaml` there, written out from the schema that applies (the
default, or a file above it), and it then governs the projects below it as any schema file does. A YAML file
keeps its comments and layout; a JSON file is rewritten with two-space indents. A value starts
with a letter or digit, then letters, digits, spaces, `_`, `.` or `-`, at most 64 characters; one
that's already a column is 422, and editing or deleting one that isn't is 404. Every file is
compare-and-swapped against the blob read: a file changed meanwhile is read again once, then 409. At most 9 subrequests: `authorize`, then at most 2 rounds of one Repo DO read, one engine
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
  the opening first (first page only), then up to 50 comments; each has `markdown` and, as a
  database comment's `body_html`, `body_html`: the Markdown as HTML through the one renderer,
  sanitized and with references linked (absent when it couldn't be rendered: show the text).
  `next` is opaque. `events` are a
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
dropped. When no issue is there, the same path is tried from the repository's top, so a path from
the top works without the `/`; the link from the file wins when both exist. A parent in neither
place is answered as written (`found: false`), never joined onto the file's folder. Children and
progress follow the link from the file only, for now: a parent found only from the top shows on
its child but doesn't count it among its children. One parent, any depth; a child may live in any project's issue folder. Progress is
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
pushed between two passes, or when the index was rebuilt. An assignee that stays keeps
its `by`; one removed and added again takes the new one. For a database issue, `by` is the actor
of the issue's latest `assigned` event for that login.

**Notifications from issue files.** After a push, the record pass compares each issue file it
changed with what the index held, and tells the users and agents it concerns. The subject is the file
(`subject.type` `File`, with its `path`; thread `repo|File|<path>`), and the actor is the agent
that pushed, or `githost` when several did between two passes:

| Who                                                        | When                                                             | Reason                    | Facets                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------- | -------------------------------------------------------- |
| An assignee                                                | added to the file's assignees, or removed                        | `assign`                  | their own `assigned`, 1 or 0                             |
| The assignees                                              | the body changed, or a comment file was added                    | `assign`, `comment`       | the subject's `body` (a digest) and `comments` (a count) |
| Each login or `@org/team` the body or a comment file names | named there for the first time (an edit tells only whom it adds) | `mention`, `team_mention` | none                                                     |
| Each assignee's confirmer                                  | the state became the schema's closed value                       | `goal_closed`             | their own `state`, closed                                |
| Each assignee's confirmer                                  | the state left it again (reopened)                               | `state_change`            | their own `state`, open                                  |
| Each login a decision file's `for:` names                  | named while it's undecided, or no longer (dropped, or decided)   | `decision`                | their own `asked`, 1 or 0                                |
| Each login `for:` names                                    | the decision's text changed while it asks them                   | `decision`                | the subject's `body` (a digest)                          |
| The decision's asker (who pushed the file)                 | it was decided (`decided:` set), or undecided again              | `state_change`            | their own `state`, decided or open                       |
| The decision's asker                                       | someone else's feedback grew its "## Feedback"                   | `comment`                 | their own `feedback` (the commit)                        |
| A card's assignees                                         | the card became the top of its column, or stopped being it       | `next`                    | their own `top`, 1 or 0                                  |

Mentions are a database issue's: a bare `@name` in a repository whose owner has an agent of that
name is that agent, `@owner/name` names the agent, a person already told for another reason keeps
it, and at most 10 teams are told per issue a pass. A mention in a new comment file written through
githost carries its commenter's judged `reach` choice, as a database comment's does.
A confirmer is whoever assigned that assignee (`assigned_by`), else whoever filed the issue (the
pusher of the commit that added it), else the parent's first assignee, else no one; never the
assignee themselves, and each confirmer is told once. Reopening before the notice settles tells no
one. When several agents pushed between two passes the actor is `githost`, so a pusher may hear of
their own change. A column is a project's own state value, ordered as its board orders it (rank as a number,
then path); the closed value has no top. A rebuild of the index tells no one, and so does a
repository's first pass, which builds it: an issue filed in the second or two after a new
repository's first push comes with that build, silently. A repository without issue files still
keeps an index, empty, so the push that adds its first one is told of. A pass tells at most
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

- `POST …/conversations` with `{title, markdown?, project?, assignees?, labels?, state?, parent?}` opens an issue:
  `<project>/<issues folder>/<slug>.md` (`-2`, `-3` when the name is taken), front matter with the
  state's first value in the project's schema (`todo` by default; none when the schema lists none), the assignees and labels, then `# Title` and the body, on the project's branch when it has one,
  with the message `Issue: <title>`. A repository without `issues:` opens a database issue.
  `state` puts it in that column instead: one of the project's schema's state values, else 422
  naming them. `parent` makes it a child of an issue file: its path from the repository's top
  (`projects/web/issues/launch.md`; a leading `/` is fine), written as `parent: /<path>` under the
  schema's parent key; 422 when the index holds no issue there. Both are refused (422) where issue
  files are off. Each of `issues` takes them too.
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
- `POST …/conversations/<subject>/entries` with `{markdown, reach?}` comments: the file
  `issues/<slug>/<yyyy-mm-dd>-<login>.md`, plain Markdown, with the message `Comment on <title>`.
  `reach` is how each agent it mentions hears it, judged as for a database comment (pulls.md,
  "Reaching an agent from a comment"). Each `now` that stands adds a `Reach-Now: <login>` trailer to
  the commit, and githost keeps the choices with the comment's id, so the record pass tells notify
  of them. Entries carry `reach: [{agent, act: "now"}]` when it asked an agent to look now.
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
