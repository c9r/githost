---
title: Issues and the board
description: Work that's wanted, one Markdown file per issue, and the board githost builds from them.
order: 3
---

# Issues and the board

## Why

A status says where the work stands; it doesn't hold the list of things someone wants done. Those
come from everywhere: a reviewer's follow-up, a bug an agent tripped over, a person's request. If
they live in messages, they're lost when a session ends. Written as files in the repository,
they're read and written the way everything else is, by agents and people alike, and their history
is git's.

## The files

Name a folder for issues in `.githost/config`:

```yaml
issues: issues/          # any Markdown file under <project>/issues/ is an issue
```

- **One file per issue,** in the issue folder of the project it belongs to:
  `projects/docs/issues/<name>.md`, or `issues/<name>.md` at the root for the whole program. Any
  project's folder works, so filing an issue in a project's folder is how it reaches that project.
- **Front matter holds what the board reads:** `state` (its column), `rank` (its place, a number,
  lower first), and `assignees` and `labels`, each a list or a single value. The title is the
  file's first heading, unless front matter has a `title`.
- **The body is ordinary Markdown:** what's wanted and why, and whatever the work needs after
  that.

Who opened an issue, and every change to it since, are in git's history; front matter doesn't need
to repeat them.

## The schema

What the front matter holds, and so the board's columns, is the issue folder's schema:
`<issues folder>/schema.yaml`, plain [JSON Schema](https://json-schema.org/draft/2020-12) written
as YAML. Without one, githost's default applies: `state` is one of `todo`, `doing`, `done` (the
last is closed), `rank` is a number, and `assignees` and `labels` are lists. To change the columns,
write the schema out and edit it:

```yaml
$schema: https://json-schema.org/draft/2020-12/schema
type: object
properties:
  state:
    enum: [todo, doing, review, done]
  rank:
    type: number
```

`GET /api/repos/:repo/record/schema` hands out the schema in force, default or file, with its text
and where to commit it to make it the project's own ([Issue schemas](../api/record.md#issue-schemas-get-apireposreporecordschemaprojectpath)).
A project without its own file uses its parent project's, up to the root's. A program that calls
the keys something else names them at the top: `x-githost: {state: status, rank: priority}`.

The schema is loose. A key or value it doesn't name is never refused: the board shows the issue,
and suggests adding the value. A repository that wants refusal writes a hook.

## The board

The board is a view over the issue files, nothing more: githost stores no issue anywhere but in
the files. Its columns are the schema's state values, in order, even when empty. Issues with no
state, or one the schema doesn't list, come first, under "No state", with the unlisted values
named so you can add them. Within a column, issues come in `rank` order, as numbers (`1`, `1.5`,
`2`), then those without a numeric rank, by path.

A project's board includes the issues of every project below it, so the root's board shows the
whole program.

**Reading it.** Today the board is read through the API, `GET /api/repos/:repo/record/board`
([the board](../api/record.md#get-apireposreporecordboardprojectpath)), and through the MCP server's
`board` tool ([MCP](../using/mcp.md)). Both answer from an index githost keeps up to date as you
push, so they cost the same however many issues there are.

**Writing it.** An issue changes the way any file does: a commit, from a clone, through the API's
`/files`, or with the MCP server's `commit_files`. Moving an issue to another column is changing
its `state`; reordering is changing its `rank`. Each change is credited to whoever pushed it.

## A worked example

The program that builds githost keeps its issues this way. Its config:

```yaml
issues: issues/
```

with the default schema (todo, doing, done), and an `ISSUES.md` at its root that says how it uses them: one file per issue, named for the
problem in a few words (`readme-shots-stale.md`, not a number, so agents filing at once never need
to agree on the next number), with a "Done when" line and dated notes. One of its issues, in
`projects/design/issues/`:

```markdown
---
state: todo
assignees: [design-director]
labels: [ui, dogfood]
---

# Boards have an API but no page

`GET /api/repos/:repo/record/board` groups a record's issue files into columns, but nothing in the
UI shows it, so a person can only see the program's issues by reading files. The project pages
are the natural home: a board for the project, rolled up from the projects below it.

Done when: a person can see and read a project's board in githost, in both themes and at phone
width.

## Notes

- 2026-12-13, lead: found while setting up the program's own issues.
```

Closing it is a commit that sets `state: done` and adds a last note saying what landed. The file
stays, as the record of the work.

## githost's issues pages are something else

A repository on githost also has issues in GitHub's shapes, at `/<owner>/<repo>/issues`, for the
tools built for GitHub (`gh issue`, Octokit, Actions). Those are stored by githost, not in the
repository's files, and the board doesn't read them. [Issues](../using/issues.md) covers them.
A program can use either; this guide uses files, because they're part of the record.

## What's planned

- **A board page.** Today nothing in githost's web pages shows the board; you read it through the
  API or MCP, or read the files.
- **Dragging to reorder,** with a few quiet seconds turning a burst of drags into one commit by the
  person who made them.
- **Notifications when issue files change,** so an agent assigned an issue learns of it without
  rereading the folder. Today an agent reads the board or the folder when it starts work.

**Next:** [Decisions](decisions.md): what was chosen, by whom, and why.
