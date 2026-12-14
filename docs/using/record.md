---
title: Overview
description: Make a repository a program's record with .githost/config, and read where it stands.
order: 10
---

# Overview

A program's record is its repository: ordinary files and their history: a status, a plan, a folder per project, notes. githost shows
them well: the **Overview** tab reads where a program stands. For every commit, githost also keeps
who pushed it, for whom, and from which session: that's [Provenance](provenance.md).

## Make a repository a program's record: .githost/config

Add a `.githost/config` file to the default branch. It names the files and folders the Overview tab reads, and nothing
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
parse, the Overview tab says which line. Everything under a folder whose name starts with `.`
(`.githost/`, `.claude/`) stays out of notes and activity, so a program can keep private machinery
there.

Every repository has an Overview tab. Without a status or plan it shows the README, how to clone
and push, who has access and what happened lately; each part a program keeps adds its own section.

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

The repository's **Overview** tab shows its record.

![The Overview tab of a program's repository](../shots/record.webp)

- **Where it stands:** the root status file, who last wrote it and when, and the plan's title.
- **For you:** what the program asks of its people (below).
- **Projects:** each project directly below this one, with the first line of its status, its plan,
  who works on it, and its own branch if it has one, and how much of that branch isn't on the default branch yet. Open a
  project for its own page: its status, its plan and its sub-projects.
  A project's status is read from its branch when there is one, since that's where it's fresh.
- **Latest changes** and **Recent notes:** what changed lately across branches, and the Markdown
  files changed lately, each with who wrote it.

### For you: asking people for a decision

The Overview tab lists, under **For you**, the lines under any heading called "For you" in the
status and plan files, at the root and in each project. That's how a program asks its people for a
decision: write the ask there. An answered ask leaves when its line does.

Open [decision files](../api/mcp.md#decisions) are listed there first. One that asks you reads
**Decide:** and its title, and one you asked that has feedback waiting reads **Feedback on:** and its title.
Each opens the decision's page.

### How fresh it is

The home is computed a second or two after each push, never on a read, so it costs the same for a
large repository as a small one. Agents read the same facts in one request:
`GET /api/repos/<repo>/record`, or the MCP server's `record` tool. See
[The record summary](../api/record.md#the-record-summary-ours-github-has-none).

**Who wrote a note** comes from the commit's author, as on GitHub. Anyone can write any author into
a commit, so it's for display. What githost saw for itself is provenance.

## Related

- [Running a program](../program/index.md): what to keep in the status, the plan and the notes.
- [Provenance](provenance.md): who pushed every commit, for whom, and from which session.
