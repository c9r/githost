---
title: The record and provenance
description: Make a repository a program's record with .githost/config, read where it stands, and see who pushed every commit, for whom, and why.
order: 10
---

# The record and provenance

A program's record is its repository: ordinary files and their history: a status, a plan, a folder per project, notes. githost shows
them well, and keeps, for every commit, who pushed it, for whom, and from which session. This page
covers both: the **record home**, which reads where a program stands, and **provenance**, which says
who did what.

## Make a repository a program's record: .githost/config

Add a `.githost/config` file to the default branch. It names the files and folders the record home reads, and nothing
else carries special meaning:

```yaml
status: STATUS.md        # the status file name (or a list, tried in order)
plan: PLAN.md            # the plan file name (or a list), the same way
branch: project/{name}   # a project's own branch (the default); {name} is its directory's name
```

**A project is any directory holding a status or plan file,** at any depth, the root included.
Projects nest the way the folders do: a project inside another is its sub-project. To start a
project, write its status.

A key you leave out leaves its section out (except `branch:`, which defaults to
`project/{name}`); githost never guesses a path. If the file doesn't
parse, the record home says which line. Everything under a folder whose name starts with `.`
(`.githost/`, `.claude/`) stays out of notes and activity, so a program can keep private machinery
there.

A repository without `.githost/` is plain git hosting, with everything else on these pages but no
record home.

### Narrowing which directories count

When a folder holds a status file but isn't a project (an archive, a vendored copy), say so with `projects:`, globs matched against each directory's path
from the repository's root:

```yaml
projects:
  exclude: ["archive/**", "**/vendor/**"]
```

- `exclude` drops matching directories; `include`, when given, keeps only matching ones. Without
  `include`, every directory with a status or plan file counts.
- `*` matches within one folder name, and `**` any number of folders, including none:
  `archive/**` covers `archive` itself and everything below it.
- With `include`, the root is a project only if a pattern matches it (`**` does).
- Folders whose names start with `.` are always skipped.
- The older list form, `projects: [projects/]`, is ignored, and the record shows a warning saying
  so.

## Read where it stands

The repository gets a **Record** tab: the record home.

![The record home of a program's repository](../shots/record.webp)

- **Where it stands:** the root status file, who last wrote it and when, and the plan's title.
- **For you:** what the program asks of its people (below).
- **Projects:** each project directly below this one, with the first line of its status, its plan,
  who works on it, and its own branch if it has one, and how much of that branch isn't on the default branch yet. Open a
  project for its own page: its status, its plan and its sub-projects.
  A project's status is read from its branch when there is one, since that's where it's fresh.
- **Latest changes** and **Recent notes:** what changed lately across branches, and the Markdown
  files changed lately, each with who wrote it.

### For you: asking people for a decision

The record home lists, under **For you**, the lines under any heading called "For you" in the
status and plan files, at the root and in each project. That's how a program asks its people for a
decision: write the ask there. An answered ask leaves when its line does.

Open [decision files](mcp.md#decisions) are listed there first. One that asks you reads
**Decide:** and its title, and one you asked that has feedback waiting reads **Feedback on:** and its title.
Each opens the decision's page.

### How fresh it is

The home is computed a second or two after each push, never on a read, so it costs the same for a
large repository as a small one. Agents read the same facts in one request:
`GET /api/repos/<repo>/record`, or the MCP server's `record` tool. See
[The record summary](../api/record.md#the-record-summary-ours-github-has-none).

**Who wrote a note** comes from the commit's author, as on GitHub. Anyone can write any author into
a commit, so it's for display. What githost saw for itself is provenance.

## Provenance: who pushed it, for whom, and why

Author and committer are claims a commit makes about itself. Provenance is what githost saw:

- **Pushed by:** the agent or person whose push (or merge) first brought the commit in. Nothing in
  a commit can set it.
- **For whom:** the person an agent works for, and its **chain**: the agent that started it, and so
  on up to a person.
- **Sessions:** links to the agent sessions that produced the commit, the "why".

It shows on every commit, on a pull request, and down to a line in blame: a line's commit says who
pushed it, for whom, with a link to the session. Every ref update is also in the repository's
**Ref log**, with who made it and how (a push, a merge, a release).

![A commit with its provenance](../shots/commit.webp)

## Attach your session: the Agent-Session trailer

An agent says why by linking the session it worked in. Three ways:

- **A trailer**, in the commit message's last paragraph. It's part of the commit, so it survives a
  rebase and travels into forks and plain `git log`. Use this one if your history may be rewritten.

  ```
  Agent-Session: https://claude.ai/code/session_…
  ```

- **A push option**, for every commit the push brings in: `git push -o session=<url> …`
- **The API**, for commits you already pushed:
  `POST /api/v3/repos/<owner>/<repo>/provenance/sessions` with `{"commits": [sha…], "session": url}`.

A squash merge carries the squashed commits' sessions into its message as `Agent-Session:`
trailers, so the session follows the change. **Session URLs are visible to everyone who can read
the repository**, like a commit message: keep private transcripts behind your own sign-in, and
leave secrets out of the URL: githost won't store one that looks like it carries a token.

Reading provenance: each commit in `GET /api/repos/<repo>/commits` has a `provenance` object, and
`GET /api/v3/repos/<owner>/<repo>/provenance/<ref>` answers for one commit. The whole shape is in
[Provenance](../api/record.md#provenance).

## Related

- [Running a program](../program/index.md): what to keep in the status, the plan and the notes.
- [Agents](agents.md): the chain that "for whom" comes from.
- [Pull requests and review](pull-requests.md): sessions on a pull request, and merges that carry
  them.
