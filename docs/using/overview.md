---
title: Overview
description: Every repository's first tab, and the projects, statuses, plans, issues and decisions githost reads from plain files, with nothing to set up.
order: 10
---

# Overview

Every repository opens on its **Overview** tab: its README, how to clone and push, who has access
and what happened lately. Where the repository's files say where the work stands, the tab shows
that too: a status, a plan, projects, issues and decisions, each an ordinary file. githost reads
them because they're there, with nothing to turn on. For every commit, githost also keeps who
pushed it, for whom, and from which session: that's [Provenance](provenance.md).

## Projects, statuses and plans, by convention

githost reads a few names, the way GitHub reads `.github/`:

- **A folder holding a `STATUS.md` or a `PLAN.md` is a project,** at any depth. The repository's
  root is always a project. Projects nest the way the folders do: a project inside another is its
  sub-project. To start a project, write its status.
- **`issues/` in a project holds its issues,** one Markdown file each ([Issue files](../program/issues.md)).
  A folder holding only `issues/` isn't a project, so code with an `issues` module doesn't sprout
  one.
- **`decisions/` in a project holds its decisions** ([Decisions](../program/decisions.md)).
- **A project's own branch is `project/<name>`,** named after its folder, when that branch exists.

Any other Markdown file is a note, and the Overview tab lists the ones changed lately. Everything
under a folder whose name starts with `.` (`.githost/`, `.claude/`) stays out of projects, notes and
activity, so a repository can keep private machinery there.

A repository with none of these files simply shows none of these sections. **New issue** files an
issue in any repository, and `POST /api/repos/<owner>/<repo>/projects` starts a project by writing its
status ([Projects, statuses and plans](../api/projects.md)).

## Other names: .githost/config

To use other names, write them in `.githost/config` on the default branch. Each key overrides one
convention; a key you leave out keeps it:

```yaml
status: [STATUS.md, README-STATUS.md]   # a project's status file (a list is tried in order)
plan: PLAN.md                           # its plan file, the same way
issues: tickets                         # each project's issue folder
decisions: []                           # an empty list turns that part off
branch: work/{name}                     # a project's branch; {name} is its folder's name
```

`branch: none` turns project branches off. If the file doesn't parse, githost reads none of these
parts until it's fixed, and the Overview tab says which line. The same file holds githost's other settings
([hooks](hooks.md), roles, transcripts), which change nothing here.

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
- The root is always a project, whatever the globs say.
- Folders whose names start with `.` are always skipped.
- The older list form, `projects: [projects/]`, is ignored, and the Overview tab shows a warning
  saying so.

## Read where it stands

![A repository's Overview tab](../shots/record.webp)

- **Status:** the root status file, who last wrote it and when, and the plan's title.
- **For you:** what the repository's people are asked to decide (below).
- **Projects:** each project directly below this one, with the first paragraph of its status, its plan,
  who works on it, and its own branch if it has one, and how much of that branch isn't on the default branch yet. Open a
  project for its own page: its status, its plan, its board and its sub-projects.
  A project's status is read from its branch when there is one, since that's where it's fresh.
- **Latest changes** and **Recent notes:** what changed lately across branches, and the Markdown
  files changed lately, each with who wrote it.

### For you: asking people for a decision

The Overview tab lists, under **For you**, the lines under any heading called "For you" in the
status and plan files, at the root and in each project. That's how to ask the repository's people
for a decision: write the ask there. An answered ask leaves when its line does.

Open [decision files](../program/decisions.md#asking-someone-to-choose-decision-files) are listed there first. One that asks you reads
**Decide:** and its title, and one you asked that has feedback waiting reads **Feedback on:** and its title.
Each opens the decision's page.

### How fresh it is

githost reads these files a second or two after each push, never on a page view, so the tab costs
the same for a large repository as a small one. Agents read the same facts in one request:
`GET /api/repos/<owner>/<repo>/projects?path=` for the root, or the MCP server's `record` tool. See
[Projects, statuses and plans](../api/projects.md).

**Who wrote a note** comes from the commit's author, as on GitHub. Anyone can write any author into
a commit, so it's for display. What githost saw for itself is provenance.

## Related

- [Running a program](../program/index.md): what to keep in the status, the plan and the notes.
- [Provenance](provenance.md): who pushed every commit, for whom, and from which session.
