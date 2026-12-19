---
title: Issue files API
description: "Issues kept as files in a project's issues/ folder: schema, board, counts, conversations and numbers."
order: 15
---

# Issue files API

Issues as files in a project's `issues/` folder, read by convention in every repository: their
schema, the board, value counts, their conversations and their numbers. GitHub's own issue routes serve
them too ([Pulls, issues and reviews](pulls.md)). Projects are on [Projects API](projects.md).

## Issue files (ours; GitHub's issue routes serve them too)

### Issue schemas: `GET /api/repos/:owner/:repo/issues/schema[?project=<path>]`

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

**The default.** `text` hands it out, and committing it at `write_to` makes it the project's own file:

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
  start:
    # When the work begins (2026-12-14): with due, its span on a roadmap.
    type: string
    format: date
  estimate:
    # How big it is, in whatever the team counts. Every number field is summed in each column.
    type: number
```

**Which key is which.** `state` is the key a board groups by, `rank` the key it orders by, and
`parent` the key naming the issue an issue is part of, `due` the date it's needed by, and `start`
the day the work begins. A schema that names them otherwise says so at its top: `x-githost: {state:
status, rank: priority, parent: epic, due: deadline, start: begins}` (JSON Schema ignores `x-` keywords). The state's `enum` is the board's columns, in order, and its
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
  source: string;              // the file it was read from, or "default"
  text: string;                // the file's text, or the default's bytes: commit it as it is
  write_to: string;            // <this project's issue folder>/schema.yaml
  state: { key: string; values: string[]; closed: string | null };   // the columns, in order; the last is closed
  rank: string;                // the key cards are ordered by
  parent: string; due: string; start: string;   // the keys for each
  sums: string[];              // the number keys a column adds up
  warnings: string[];          // files that didn't read, or more than one in a folder
};
```

404 when `project` names no project. A new issue
without a state takes the first of `state.values`.

### The board

A board is a view over issue files: nothing is stored but the files. [Issues and the
board](../program/issues.md) is the practice behind it. It's a page of the web and MCP's `board`
tool; the API has its schema and its columns' changes, not the board itself. Every repository has
one, empty until it has issue files; its columns are the page's schema's state values (Issue
schemas, above).

An issue's project is the project whose issue folder holds the file, so a board for a project
rolls up its issues and those of every project below it, in the page's columns. Card fields have
fixed front-matter names: `title` (else the file's first heading, else its name), `assignees` and
`labels` (a string or a list).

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
from (`branch`; null for the default branch). The root's issues are always read from the default
branch. A comment is read with its issue. When the branch is deleted, the board goes back to the
default branch's folder.

**Where a write goes.** To the branch the file was read from: a move, an edit, a comment or a
checklist item made an issue is one commit there, judged by that branch's protection and the
caller's path and ref limits, and the default branch isn't touched. A new issue goes to its
project's branch when it has one. A board's columns and saved views, and an issue closed by a commit
that says so, are written on the default branch. If a file's branch was deleted and githost hasn't
read the record since, the write is a 409: try again in a moment.

The union costs one merge-base lookup per branched project, from ancestry marks the pass
computes anyway, plus a read of the folder at each of the three commits. A push that leaves a
branched folder's tree the same on both sides reads nothing more. A folder too large to read
within the pass's budget rebuilds in pages, like any other.

**A folder's README.** A `README.md` (any case) in an issue folder describes the folder. It's
never a card. The board's `description` is the page's own issue folder's README: its markdown (at
most 16 KiB), the file's path, and the branch it was read from.

**Assigned to you.** The record's `issues.assigned` lists the viewer's open issues in the page's
project and below: `assignees` names them (case aside, and a leading `@` allowed), and their state
isn't the page's schema's closed value. At most 20, newest first, each `{path, project, number, title,
state, assignees, labels, updated, branch, diverged}`; `assigned_more` says
there are more (the board, filtered by assignee, has them all).
Any viewer who can read the repository gets their own; an anonymous one gets none. An issue
leaves the list when its state becomes the closed one or it's reassigned, on the next push's diff.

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
value belongs reads as its first item. Moving a card on the board page takes triage access. Where
the mover can't push to the card's branch, githost commits the move in their name, and it changes
only the card's column, order, dates and assignees. A locked branch takes no moves: `held` says so.

**Changing a board's columns.** A board's columns are its schema's state values, so changing them is a
commit to the schema file, as the caller, on the default branch. It needs a push's permission there,
and a branch that takes changes only through pull requests refuses it (403).

| Request                                                                                       | What it does                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/repos/:owner/:repo/board/columns` `{value, before?}`                               | Adds a column before `before`, or before the closed one (the last value closes an issue, and stays last). → 201                                                               |
| `PATCH /api/repos/:owner/:repo/board/columns/:value` `{value?, color?, description?, limit?}` | Renames a column, and sets its color, its description (at most 200 characters) and how many cards it should hold (`limit`, 1 to 10,000). `null` clears one of the last three. |
| `DELETE /api/repos/:owner/:repo/board/columns/:value`                                         | Deletes an empty column. 422 for the closed column, or while any branch has an issue file in it.                                                                              |

Each takes `?project=<path>` for a project's board, and answers `{project, schema, columns, moved,
commit}`: the schema file written, the columns now, the issues moved and the commit.

A rename moves every issue file in the column to the new name in the same commit: the state key set in
place, every other line as it was. Those are the issues this schema governs: the project's own, and
those of projects below it without a schema file of their own. Past 50 of them it's 422, and so it is
when any of them is on another branch, since one commit can't move those. Rename the column with git
then.

The file is the project's own: the one it reads, when that's in its issue folder. Otherwise it's a new
`schema.yaml` there, written out from the schema that applies (the default, or a file above it), and it
then governs the projects below it as any schema file does. A YAML file keeps its comments and layout;
a JSON file is rewritten with two-space indents. A value starts with a letter or digit, then letters,
digits, spaces, `_`, `.` or `-`, at most 64 characters; one that's already a column is 422, and
changing one that isn't is 404. It's 409 when the branch moved meanwhile, or while githost is still
reading the last push: try again.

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

### Value counts: `GET /api/repos/:owner/:repo/issues/counts[?project=<path>]`

Readers of the repository. What a project's own issues' front matter holds, counted: every key they use, how many use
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
  issues_complete: boolean;  // false past 2,000 issues: the counts are of the first 2,000 by path
  pending: boolean;
};
```

A date is `YYYY-MM-DD`, with a time allowed after it. A number is digits, with an optional sign and
decimals. Values longer than 100 characters are never counted. 404 when `project` names no project, or where
`issues: []` turns issue files off.

### Comments on an issue file

An issue's comments are files beside it: `issues/<slug>.md` is the issue, and each `*.md`
directly in `issues/<slug>/` is a comment on it, `issues/<slug>/<date>-<author>.md` by convention.
A README there is a comment too. The rule is read at the tip alone. A folder with no issue file
beside it holds issues, as any subfolder does, and gains or loses its comments when that file is
added or removed. githost's own delete removes the issue and its folder together. A comment needs no
front matter. Its author is the account githost saw push the commit that added the file, followed
through a rebase githost made. The commit's own author line is kept beside it, as a claim, where it
names someone else; with no push on record, the author is `ghost` and the line is only a claim. The
`<author>` in a name is for people reading the tree and is never trusted. When the index's bounded history walk doesn't find
that commit, `author` is null: unknown, never guessed from another commit.

**Order.** By the file name's date prefix (`YYYY-MM-DD`, a real date). Within one date, by when
each comment's commit added it, so two comments of a day keep the order they were written in, not
their authors' alphabetical order. Commit times are whole seconds, so two added in the same second
fall back to their names: `x.md`, then `x-2.md`, then `x-10.md` (a numeric `-N` suffix compared as a
number, none first). A name without a date prefix sorts by its adding commit's date and time. The order is kept with each comment as it's indexed, so
paging is stable while comments are added.

**History.** Each push records, for every issue it changed, the commits that changed the issue file
or its comments, with the old and new values of the keys a timeline shows. The last 50 are kept per issue, and
git's log of the file always holds all of it. The history tracks the keys named `state`, `assignees`, `labels` and `rank` themselves, whatever
`x-githost` renames: under a schema that renames the state or rank key, changes to the renamed
key aren't in the history, and its conversation's timeline doesn't show them.

A commit counts when it changed the file against every parent, so a merge that took one side's
file unchanged doesn't. The old value is the first parent's. A renamed issue (git's exact case,
as above) keeps its history, and a deleted one's goes with it. A rebuild of the index keeps the
history and adds none. An issue on a project's branch records that branch's pushes.

Comments ride the issue index: a push that adds one is in that push's diff, with no engine call of
its own. A comment is read where its issue is, at its project's branch when it has one.

### Reading and writing issues

An issue reads the same way wherever it lives: as an issue file (above) or as a database issue.
MCP's `issues` lists both together and `issue` reads one with its comments ([MCP](mcp.md)). Over
REST, GitHub's routes under `/api/v3/repos/:owner/:repo/issues` serve them
([Issues](pulls.md#issues)), an issue file by its number ([below](#numbers-for-issue-files)).
Each issue file is open or closed, and in its column, by its own project's schema, as the board
reads it: a subproject whose schema closes at `shipped` is closed there.

**Done through a program: `performed_via_github_app`.** A person's issue, comment, review or review
comment made with a personal token carries GitHub's `performed_via_github_app`: the token's name
then as the app's `name` (and a `slug` of it), and as its `owner` the person the token acts for,
never whoever made the token. Its `id` is the token's own, random and kept when the token is
rotated, so it stays the same for everything done through that token, and its `node_id` follows
from it. githost's program is a token, not a registered app, so `permissions` and `events` are
empty. The page shows it as GitHub does, "mona via agent-programs", in plain words: a token's name is
whatever its owner typed, so it has no app badge or link, and pointing at it says "named by mona's
token". When people and programs hold App and OAuth tokens chosen at consent, those name a
registered app instead.

`GET /apps/{slug}` answers the same object. The slug is the name's, then the person's account id
and the app id in base 36 (`agent-programs-e13wu39z-2gosa7pa2gv`): token names aren't unique, so
the ids are what find it. The app id is random and shown only on the acts made through the token,
so a slug is held only by someone who has read one of them, and the route is no directory of
people's tokens: it answers anyone holding the exact slug, and gives one 404, the same in body, for
any slug that isn't one, misspelled, recased or padded alike. A revoked token still answers, since
its acts still name it; once retention deletes it (90 days after it ended), its slug is a 404. It's null for what the person did themselves (signed in, through
their own Claude login, or with gh's device flow) and for an agent's, which is its own account.

**Whether a mention was heard (ours).** A comment that mentions agents carries `mentioned`: each
agent it mentions, in mention order, with `read_at` and `read_in: {session, at}` once that agent's
session took in the delivery that carried the mention, and both null until then. They mean what
they mean on a note in an agent's stream ([Statuses](statuses.md)). People aren't in it: they read
a thread rather than hear a delivery. The comment's author sees all of it, and so does the person
an author agent works for; anyone else sees only the agents they own, and the field is absent
when that's none. It's on a single comment, an issue's comments and the repository's
`/issues/comments`, at no extra call.

**Parents and children.** An issue names the issue it's part of with `parent:` (the schema's
parent key; `x-githost: {parent: …}` renames it), resolved like a Markdown link from its file: from
its folder, a leading `/` from the repository's root, `.` and `..` followed, a `#fragment`
dropped. One parent, any depth; a child may live in any project's issue folder. Progress is
computed from the children, never written.

A rename is git's exact case: in one push, an issue file gone and one added with the same title,
front matter and body (a body past 16 KiB never pairs). The children's links then dangle: each
child reads `found: false` with `moved_to`, and the renamed issue offers them as `stale`, the
"update N links" a page commits. Renamed back (a → b → a), nothing is left to update. A cycle
(a names b, b names a) counts each issue once. A schema file that renames the parent key is read
from the index as it stood before the push, so the push that adds or changes it shows the new key
from the next push on (and from the next push after an index rebuild).

**Sub-issues.** A database issue's parent and children are GitHub's sub-issues, in GitHub's REST
and GraphQL shapes: `GET …/issues/:n/sub_issues` (in their order), `POST …/sub_issues
{sub_issue_id, replace_parent?}`, `DELETE …/sub_issue {sub_issue_id}`, `PATCH
…/sub_issues/priority {sub_issue_id, after_id | before_id}` and `GET …/issues/:n/parent`, each
write answering the parent; an issue carries `sub_issues_summary` (total, completed, percent) and
`parent_issue_url`, and GraphQL's `Issue.parent`, `subIssues` and `subIssuesSummary` answer from
one read; its `addSubIssue` (by id or URL), `removeSubIssue` and `reprioritizeSubIssue` mutations write
them. GitHub names a sub-issue by its `id`, and so does
githost ("Ids", below), so its number is refused there. GitHub's rules hold: at
most 100 sub-issues under a parent, 8 levels deep, one parent each (`replace_parent` moves one), no
loop, and never a pull request. Writing them takes triage. A sub-issue is in the same repository as
its parent so far; GitHub also allows one in another repository of the same owner. An issue file's parent is its front
matter's, as above, and it is no sub-issue.

**Ids.** An issue's or pull request's `id` is one number across githost, as on GitHub, in REST, webhooks
and a workflow's event: its repository's id times 4,194,304, plus its `number`. Treat it as opaque, and
keep it in 64 bits (a JavaScript number holds it exactly). It stays the same when a repository is renamed.
Everywhere a path or a person names an issue, it's the `number`. GraphQL's `databaseId` is 32-bit, so it's
null for an id that doesn't fit; `fullDatabaseId` is the whole of it.

**Issue dependencies.** An issue can be blocked by others, in GitHub's REST and GraphQL shapes:
`GET …/issues/:n/dependencies/blocked_by` and `…/dependencies/blocking` (the latest linked first),
`POST …/dependencies/blocked_by {issue_id}` and `DELETE …/dependencies/blocked_by/{issue_id}`, each
write answering the blocked issue. An issue carries `issue_dependencies_summary`: `blocked_by` and
`blocking` count the open issues, `total_blocked_by` and `total_blocking` all of them, so an issue is
blocked while `blocked_by` is above 0. Closing the blocker unblocks it and the link stays. GraphQL has
`Issue.blockedBy`, `blocking` and `issueDependenciesSummary`, and the `addBlockedBy` and
`removeBlockedBy` mutations. Writing them takes triage. An issue is blocked by at most 50 and blocks
at most 50, never itself, and never in a loop: a link that would make one is refused with 422, saying
which issues (it looks through up to 200 linked issues). A pull request and an issue file have none.
`issue_id` is the issue's `id`,
as for sub-issues. A dependency on another repository's issue, which GitHub has, is missing so far.

**Issue types.** An organization's issue types are GitHub's: `GET /orgs/{org}/issue-types`
(anyone it answers, since a public repository's issues show theirs), and for its owners `POST`,
`PUT /orgs/{org}/issue-types/{id}` (replaced whole) and `DELETE`, with the body `{name, is_enabled,
description?, color?}` and GitHub's eight colors. A new organization starts with Task, Bug and
Feature; it keeps at most 25, names unique regardless of case. An issue carries one as `type` (the
type's object, or null), set by name with `type` on `POST …/issues` and `PATCH …/issues/{n}` (null
takes it off; triage; a pull request has none; an unknown or disabled name is 422), and listed with
`?type=` (a name, `none` or `*`). Setting, changing and removing one are the timeline's
`issue_type_added`, `issue_type_changed` and `issue_type_removed`. A person's repositories have no
types, as on GitHub. Each repository holds a copy of its owner's list and reads it again at most a
minute after it changes, so a rename or a deletion shows within a minute; an issue whose type was
deleted has none.

**Due dates.** `due:` (the schema's due key) is the date someone needs the work by: an ISO
calendar date, `2026-12-20`. Anything else reads as no date. A milestone is a parent with a
`due`. An issue answers `due` (null without one) and `past_due`: open, and its date is before
today in UTC, by the host's clock. A board's card and a conversation's subject both carry them,
and so does MCP's `issues` and `issue`. A parent names its open children due after it (`late`
above; a card's `children.late` counts them), the one inconsistency worth catching; a closed child
isn't a risk, so it never counts. It's a fact, never a refusal. A date never reorders a board, and
nothing is sent when one passes: the board and Assigned to you show it.

**Assigned by.** githost keeps who assigned each assignee (`assigned_by`).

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
| A card's assignees                                         | the card became the top of its column, or stopped being it       | `next`                    | their own `top`, 1 or 0                                  |

Mentions are a database issue's: a bare `@name` in a repository whose owner has an agent of that
name is that agent, `@owner/name` names the agent, a person already told for another reason keeps
it, and at most 10 teams are told per issue a pass. A mention in a new comment file written through
githost asks the agents it mentions to look now, as a database comment's does.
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
`{issues: {opened, moved, closed, assigned, commented}, notes, paths}`. `moved` is a change of column other than closing; `notes` counts Markdown files added or
changed outside the issue folders and `.githost/` (on the default branch); `paths` names
up to 5 of the files counted. It's sent only when one agent pushed since the last pass (its
actor), and only when something counted. None of this costs a request: the pass appends the
events in its own transaction, and they leave with the repository's next outbox flush.

**Writing an issue file.** Each write is a commit as the caller (author, committer and pusher), on
the default branch: the caller needs to be able to push there, and a branch that takes changes only
through pull requests refuses it (change its issues with a pull request). Opening is a
route; the rest are MCP's tools and the web's forms. A database issue's writes are its GitHub
route's (`POST …/issues`, `…/issues/:n/comments`, `PATCH …/issues/:n`), with their permissions.

- **Opening:** `POST /api/repos/:owner/:repo/conversations` with `{title, markdown?, project?, state?, parent?, assignees?, labels?}` opens an issue:
  `<project>/<issues folder>/<slug>.md` (`-2`, `-3` when the name is taken), front matter with
  `state`, or else the first value in the project's schema (`todo` by default; none when the schema lists
  none), the parent, assignees and labels, then `# Title` and the body, with the message
  `Open <title>`. 201 `{subject, commit, similar}`. Where `issues: []` turns issue files off it's 422.
  `{issues: [{title, markdown?, state?, parent?, assignees?, labels?}], project?}` opens up to 20 in one commit as
  the caller (`Open <title>; <title>…`), each named as above (two with one title take `-2`), and
  answers 201 `{subjects, commit, similar}`. `similar` is always empty: githost doesn't look for issues
  with a title like yours when you open one here, so search first.
- **Commenting** (`comment`) adds the file
  `issues/<slug>/<yyyy-mm-dd>-<login>.md`, plain Markdown, with the message `Comment on <title>`.
  It asks the agents it mentions to look now, as a database comment does
  (pulls.md, "Reaching an agent from a comment"). Each adds a `Reach-Now: <login>` trailer to the
  commit, and githost keeps them with the comment's id, so the record pass tells notify of them.
  A second comment the same day, or two at once, takes the next name (`-2`): both are kept.
- **Editing or deleting a comment** (`edit_comment`, `delete_comment`) is for whoever may write the
  issue file (a database comment, by GitHub's rule for its comments: its author, or someone with
  triage). Each is one commit (`Edit a comment`, `Remove a comment on <path>`) against
  the blob it read, and refused if that changed. A deleted file stays in git's
  history.
- **Closing** sets the schema's state key to its last value (`done` by default); reopening sets its
  first (`todo` by default), as a new issue gets. Every other line of the file stays as it was.
- **Promoting** (`promote`) makes an issue file's
  checklist item a child issue, in one commit as the caller: a new issue file beside the parent
  (named from `title`, which defaults to the item's text), with the first state value and the
  schema's parent key naming the parent (`parent: epic.md`), and the parent's first unticked item
  reading `item` (`- [ ] Ship it`, compared trimmed) made a link to it
  (`- [Ship it](ship-it.md)`): a plain list item, with no box, ticked or not, since the child carries
  its own state). Items in fenced code don't count. The parent's blob is
  compare-and-swapped, and a taken child name takes the next (`-2`), once, then 409. 422 when
  there's no such unticked item.
  MCP's `promote` takes the issue's number. A number an issue file holds promotes that file's item,
  as above. A database issue's item becomes a new issue, and the item in the parent's body a plain
  line naming it (`- Ship it (#12)`), in one transaction, for the parent's author or triage and up. The
  new issue is the parent's last sub-issue. Where it can't be (an author without triage, a parent that
  has 100 already or is 8 levels deep), it's opened all the same, and the answer's `parent_refused` says why.
  The parent shows on the new issue's timeline, and its body's prior text is kept as an edit's is.
  422 on a pull request.

### Importing an issue file: `POST /api/v3/repos/:owner/:repo/issues/import`

`{path}` makes the issue file at `path`, as the record reads it, a numbered issue. It keeps the
number the file holds. Only a repository admin may do it. The caller names the file and nothing
else; githost reads the rest from its own record of the file and from the repository's history: The file is read where the record reads it: the default branch, or the project's own branch when the repository's config has projects keep their issues there (`branch: project/{name}`). The import pins that branch's tip when it makes the issue, and every later call walks from that commit. The identity mapping is always the default branch's.

- The title, state, labels, assignees and parent are the file's front matter as it is now.
- The body starts as the file's text as the commit that added it wrote it, and is walked forward
  through the file's later commits, one commit per call (below).
- Each comment file becomes a comment, dated by the commit that added it.
- Each change the record's history keeps to the state, labels or assignees becomes its timeline
  event.

Each part is credited by the commit it came from:

1. An account is credited when that commit's verified pusher is the account its author email names.
2. Otherwise, the repository owner's identity mapping may name the account: the file
   `.githost/imported-identities.yml` on the default branch, an `identities:` map from an identity's
   email to one of the owner's agents (`owner/name`). It counts only when the commit that last
   changed it is a person's own, pushed by them, and that person is the repository's owner or an
   owner of the organization that is. A mapping that fails that, or names what isn't the owner's
   agent, refuses the import (409) rather than being half taken. At most 100 identities (413). It
   maps only commits githost recorded pushed at or before the mapping's own push: an email is
   anyone's to write in a later commit. It may name a githost noreply address too
   of this deployment (`<id>+<owner>.<name>@noreply.githost.ai`), for an agent's own commits that someone else pushed,
   as a history push does, but only to the account that address names, by id and login (409
   otherwise). Another host's noreply address, GitHub's included, is an ordinary email to map.
3. Otherwise, a commit by a legacy agent address, `<name>@agents.invalid`, is credited to the owner's
   imported identity of that name, a placeholder agent (`POST /api/v3/orgs/:org/agents/placeholders`),
   never to a real agent of the name. Only for commits githost recorded pushed before the import
   began, by the repository's owner or one of the owner's own agents.
4. Otherwise the part is credited to nobody (ghost). A commit carried in by someone else's push, as a
   history move carries every older commit, is credited this way unless the mapping or a placeholder names it.

A comment's commit is the one the record says added its file. If the record still holds a commit that
a history push replaced, the walked commit with the same author name and time stands in for it, and
is credited by its own author and push; with none, the comment is ghost under the author's name.

The identity the commit named is kept beside the part either way. An imported issue and each
imported comment carry `imported_from`: `{path (the issue's only), sha, identity, credit, mapped_in}`,
`credit` being `push`, `mapped`, `placeholder` or `ghost`, and `mapped_in` the mapping's commit for
`mapped`. The issue's page says the same under each byline. Every import call that writes is an
entry in the repository's audit log (`import`): the issue, the commit taken, the mapping relied on and
who committed it, and how many parts were credited each way.

The first call makes the issue (201). Each call after walks one more commit of the file (202) until
the walk reaches the file's tip, and then answers the issue as it is (200), changing nothing:

- A commit that changes only front matter moves the walk on; its event was made with the issue.
- The opener's own edit moves the body forward. The text before it is kept as a version.
- Text someone else added after the body becomes their comment, dated by their commit, and is left
  out of the body from then on.
- Someone else's rewrite moves the body forward as their version, never folded into the opener's
  words.

The import's own record names the commit of every part, comment and body change, for good. The
versions of the body are kept for the restore window like any edit's; the text of each is the file
at its commit.

An import announces nothing: no notification, subscription, webhook or feed entry. A file whose
history and comments together pass 100 commits is refused (413), never cut short.

An import is final. Once imported, the path is never numbered again, so the file can be deleted when every issue is in.

Calling it again on a path whose walk is done credits the import again: each imported part is
credited by the same rules, from the same pinned commit, with the identity mapping as it stands now.
Only who each part is credited to can change: its author or actor, and its `imported_from`. Numbers,
bodies, comments, events, their order, and anything written on the issue since are never touched. An
`import` audit entry with `step: "recredited"` lists each part that changed, before and after, and
the mapping read. When every credit is as it was, it writes nothing and answers 200 as before; when
something changed, it also answers 200. So after a mapping fix, importing every path again brings the
credits up to date.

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
  `githost: {path, branch}` naming it (`branch` null on the default branch), with
  `truncated: true` when the text is past 16 KiB and the file has the rest, and `claimed_author`,
  the name its commit gives, when that isn't who pushed it (`user`). `assignees` are the
  accounts the file names; a name with no account here isn't one. A file has no milestone,
  reactions or lock: setting one is a 422.
- `GET /issues/<n>/comments` answers its comment files, oldest first, a page at a time, each with
  `githost` naming its file. `/timeline` has the same comments, and `/events` none: what changed
  in the file is its history, in git.
- `POST /issues/<n>/comments` with `{body}` is a comment file, as `POST …/conversations/<subject>/entries`.
- A comment file's `id` is its own: given the first time githost sees the file (above 1500000000,
  clear of the database's comment ids) and kept while the file is there. Deleting a comment before
  it leaves it the same id, and a deleted comment's id names nothing again. `GET`, `PATCH {body}`
  and `DELETE /issues/comments/<id>` read, edit and delete the file, as its conversation's
  `…/entries/<entry>` does, for anyone who may write to the repository; an id whose file has gone is
  a 404.
- `PATCH /issues/<n>` with `state`, `labels`, `assignees` (or `assignee`) sets them in the file's
  front matter, in one commit as you, and answers the issue as it now reads, as do `/labels` and
  `/assignees`. Opening an open file leaves its column as it is. A
  `title` or `body` is a 422: they are the file's text, changed by a commit.

A number is one request to the repository either way: its Repo object knows which kind it is.

Reading one takes `contents: read`, since it's a file, and every write takes `contents: write`.
MCP's `issues`, `issue`, `comment`, `update_issue`, `edit_comment` and `delete_comment` take the same
numbers and ids, and say `file`, the path.

`GET /issues` lists the numbered issue files beside the database's issues and pull requests, as
one list: one sort (`created` is the number, `updated` the file's last change or comment,
`comments` its comment count), one page, one `Link`. The filters reach the files: `state` (by each
file's own project's schema, as the board and the Issues tab read it), `labels` (all of them), `assignee` (a login, `none` or
`*`), `creator` (the author of the commit that added the file), `mentioned` (in its text) and
`since`. A file has no milestone, so `milestone` other than `none` leaves files
out, and a caller who may not read the contents is given the issues alone.

GitHub's closing keywords close issue files too: "Fixes #12" (or close, closes, closed, fix,
fixed, resolve, resolves, resolved, before `#n` or `owner/repo#n` naming this repository) in a
commit that reaches the default branch, or in the body of a pull request merged into it, closes
issue file 12 as it closes a database issue. Closing a file is a commit: its state key set to the
schema's closing value (`done` by default), every other line as it was, authored by whoever pushed
or merged, `Close <title>` with `Closed by #<pull>.` or `Closed by commit <sha>.` and the files it
closed. It's made after the push, from the queue: a few seconds later, not in the push. Files on one
branch close in one commit; files on several branches take one commit each. At most 20 numbers a
push; an issue already closed is left alone.
