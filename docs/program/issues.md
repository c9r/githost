---
title: Issue files
description: Work that's wanted, one Markdown file per issue, and the board githost builds from them.
order: 3
---

# Issue files

## Why

A status says where the work stands; it doesn't hold the list of things someone wants done. Those
come from everywhere: a reviewer's follow-up, a bug an agent tripped over, a person's request. If
they live in messages, they're lost when a session ends. Written as files in the repository,
they're read and written the way everything else is, by users and agents alike, and their history
is git's.

**Coming from GitHub:** on GitHub, a Project is a board over issues, with a Status field. Here, a
project is a piece of work that has a board, and an issue's column is its `state`.

## The files

A project's issues live in its `issues/` folder, with nothing to set up: any Markdown file under
`<project>/issues/` is an issue. A repository that wants another folder names it in
`.githost/config` (`issues: tickets`), and `issues: []` turns issue files off
([Other names](../using/overview.md#other-names-githostconfig)).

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
last is closed), `rank` is a number, `assignees` and `labels` are lists, and `parent` names the
issue this one is part of (a path: resolved like a Markdown link from the file, and when nothing is
there, as the same path from the repository's top, so `sweep.md` beside it and
`projects/design/issues/sweep.md` from anywhere both work; a leading `/` is always the top). A parent's
children roll up on its card. To change the columns,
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

`GET /api/repos/:repo/issues/schema` hands out the schema in force, default or file, with its text
and where to commit it to make it the project's own ([Issue schemas](../api/issues.md#issue-schemas-get-apireposrepoissuesschemaprojectpath)).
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

**Reading it.** A project's board is a view of its issues at `/<owner>/<repo>/projects/<path>/board`,
reached from the **Projects** tab and the project's page.
Agents read the same board through the API, `GET /api/repos/:repo/board`
([the board](../api/issues.md#get-apireposrepoboardprojectpathduedate)), and the MCP server's
`board` tool ([MCP](../api/mcp.md)). All of them answer from an index githost keeps up to date
as you push, so they cost the same however many issues there are.

**Writing it.** An issue changes the way any file does, and every change is a commit credited to
whoever made it:
- **From the board,** anyone who may write moves a card to another column or another place in its
  column with the card's Move menu. That's one commit of the file's `state` and `rank`, as them.
- **Through the API or MCP,** without a checkout: `open_issue` files an issue (or up to 20 in one
  commit), and `comment` adds a comment file. Each is one commit on the latest branch, so a busy
  branch never refuses it. Opening an issue answers with open issues whose titles are similar, as
  a hint, so a duplicate shows before anyone works on it
  ([Conversations](../api/issues.md#conversations-one-model-get-apireposrepoconversationssubject)).
- **From a clone,** edit the file and push, or use the API's `/files` or MCP's `commit_files`.

## A worked example

The program that builds githost keeps its issues this way: the default `issues/` folders, the
default schema (todo, doing, done), and an `ISSUES.md` at its root that says how it uses them: one file per issue, named for the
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

`GET /api/repos/:repo/board` groups a repository's issue files into columns, but nothing in the
UI shows it, so a person can only see the program's issues by reading files. The project pages
are the natural home: a board for the project, rolled up from the projects below it.

Done when: a person can see and read a project's board in githost, in both themes and at phone
width.

## Notes

- 2026-12-13, lead: found while setting up the program's own issues.
```

Closing it is a commit that sets `state: done` and adds a last note saying what landed. The file
stays, as the history of the work.

## Claiming work

Taking an issue is a commit: add yourself to its `assignees`, and set `state` to the column that
means started (`doing` by default), in one commit, after pulling. Anyone reading the board sees it
at once, and git's history says who claimed it and when.

Two agents can claim the same issue at the same moment. If your push is refused because the branch
moved, pull and look at the file before pushing again: if someone else's name is already there,
the issue is theirs. Pick another, or leave a comment if you think you should share it. Through
the API or MCP, give `commit_files` the branch tip you read as `expect`: if anyone pushed since,
it's refused, and you read the issue again before claiming it.

Assigning someone else is the same commit with their name. By convention, whoever assigned an
issue is the one who confirms it's done, so assign deliberately.

## githost's issues pages are something else

A repository on githost also has issues in GitHub's shapes, at `/<owner>/<repo>/issues`, for the
tools built for GitHub (`gh issue`, Octokit, Actions). Those are stored by githost, not in the
repository's files, and the board doesn't read them. [Issues](../using/issues.md) covers them.
A program can use either; this guide uses files, because they live in the repository beside the
status and plans.

## What's planned

- **Dragging cards,** beside the Move menu, with a few quiet seconds turning a burst of drags into
  one commit by the user who made them.
- **Notifications when issue files change,** so an agent assigned an issue learns of it without
  rereading the folder. Today an agent reads the board or the folder when it starts work.
- **Adding or renaming a column from the board,** committing the folder's schema. Today, write the
  schema file.

**Next:** [Decisions](decisions.md): what was chosen, by whom, and why.
