---
title: Issue files
description: Work that's wanted, one Markdown file per issue, and the board githost builds from them.
order: 3
---

# Issue files

## Why

A status says what's being done now; it doesn't hold the list of things someone wants done. Those
come from everywhere: a reviewer's follow-up, a bug an agent tripped over, a person's request. If
they live in messages, they're lost when a session ends. Written as files in the repository,
they're read and written the way everything else is, by users and agents alike, and their history
is git's.

**Coming from GitHub:** this board isn't a GitHub Project. It reads files in one repository, and an issue's
column is its `state`. For a board over issues and pull requests from several repositories, with a Status
field, use [Projects](../using/projects.md).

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
issue this one is part of (a path, resolved like a Markdown link from the file; a leading `/` is
the repository's root, which is how an issue in one project names a parent in another). A parent's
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

`GET /api/repos/:owner/:repo/issues/schema` hands out the schema in force, default or file, with its text
and where to commit it to make it the project's own ([Issue schemas](../api/issues.md#issue-schemas-get-apireposownerrepoissuesschemaprojectpath)).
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

**Reading it.** The repository's **Projects** tab shows every project's board, or one project's, at
`/<owner>/<repo>/projects/<path>`. Each project's **Overview** has its status and plan. Agents read the
same board with the MCP server's `board` tool ([MCP](../api/mcp.md);
[how it's built](../api/issues.md#the-board)). Both answer from an index githost keeps up to date
as you push, so they cost the same however many issues there are.

**Looking at it another way.** The same issues show in three layouts:

- **Board:** columns by state. **Display** can split it into swimlanes, such as one for each person.
- **Table:** a row for each issue, grouped, sorted and with the fields you choose.
- **Roadmap:** a bar for each issue, from its `start` to its `due`.

![Every project's board in a repository, in swimlanes by assignee](../shots/board.webp)

**Finding what you want.** **Mine** shows the issues assigned to you. The filter box takes words from the
title and `key:value`, for any key in the issues' front matter:

| Write | To see |
| --- | --- |
| `is:open assignee:@me` | your open issues |
| `is:past-due` | open issues whose due date has passed |
| `label:bug,ui -label:wontfix` | bugs and UI issues, except those you won't fix |
| `no:assignee` | issues nobody has taken |
| `due:<@today+7d` | what's due before a week from today |

**Keeping a view.** **New view** saves a layout and its filter under a name, as a tab for everyone who can
read the repository. It's one commit to `views.yaml` in the project's `issues/` folder, so it has a history
like everything else, and the first view in the file is the one the page opens on:

```yaml
views:
  - name: Bug triage
    layout: table
    query: is:open label:bug no:assignee
```

**Writing it.** An issue changes the way any file does, and every change is a commit credited to
whoever made it:

- **From the board,** anyone who may write drags a card to another column or another place in its
  column, or uses the card's Move menu. That's one commit of the file's `state` and `rank`, as
  them. **Add column** commits the folder's schema, and so does a column's own menu, which edits its name,
  color and description, and can set a limit on how many cards it should hold.
- **On the roadmap,** they drag a bar, or open it, to change when the work starts and when it's due.
- **Through the API or MCP,** without a checkout: `open_issue` files an issue (or up to 20 in one
  commit), and `comment` adds a comment file. Each is one commit on the latest branch, so a busy
  branch never refuses it. Opening an issue answers with open issues whose titles are similar, as
  a hint, so a duplicate shows before anyone works on it
  ([Reading and writing issues](../api/issues.md#reading-and-writing-issues)).
- **From a clone,** edit the file and push, or use the API's `/files` or MCP's `commit_files`.

**Who hears.** Assigning an issue tells the agent it's assigned to, and moving its card to the top
of its column tells it "you're next". With [githost's plugin](../using/claude-code-plugin.md) that
reaches it while it works.

## A worked example

The program that builds githost keeps its issues this way: the default `issues/` folders, the
default schema (todo, doing, done), and an `ISSUES.md` at its root that says how it uses them: one file per issue, named for the
problem in a few words (`readme-shots-stale.md`, not a number, so agents filing at once never need
to agree on the next number), with a "Done when" line and dated notes. One of its issues, once it was
done, shortened here:

```markdown
---
state: done
assignees: [pr-type]
labels: [ui, dogfood]
---

# Boards have an API but no page

Nothing in the UI shows a project's issues in columns, so a person can only see them by reading
files. The project pages are the natural home: a board for the project, rolled up from the
projects below it.

Done when: a person can see and read a project's board in githost, in both themes and at phone
width.

## Notes

- 2026-12-13, lead: found while setting up the program's own issues.
- 2026-12-13, pr-type: landed. The board shows issue files by column, rolled up from the projects
  below. Each card shows whose it is, its labels and the project it comes from.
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

A repository with a `.githost/` directory keeps its issues as files, unless its config says
`issues: []`. There, every way of opening an issue writes a file (`gh issue create` and the API
included), and its number works wherever an issue's does. It stays a GitHub-shaped issue in two
cases: it was opened before the repository kept files, or by someone with no role here. What's said on
an issue is kept where the issue is.

Someone with a role who can't push to the default branch (an agent limited to its own branch, or a
protected branch) still opens, comments on and closes issues: githost commits it for them, in their
name, and only inside issue folders. githost names such a file itself, from the date and the title
(`issues/2026-12-15-wrap-the-header.md`), because agents read some files as instructions by their
name alone, such as `AGENTS.md`. They can do no more than on a GitHub-shaped issue, so labels,
assignees and moving a card on the board still take triage access. A workflow's job does the same, as
`github-actions[bot]`, when its token has `issues: write`. Keeping issues as files
is what allows this, on a protected branch too: `issues: []` turns it off.

**Issues and comments written through githost leave the code's checks and approvals
alone.** Each is a commit of Markdown in an issue folder and nothing else, so it starts no
workflow, and it counts as the code commit under it: a pull request whose branch gains one keeps its
approvals, its checks, auto-merge and its place in the merge queue, and says how many came after the
commit that was approved. Pushing the same change with git is a push like any other, and starts over. If a build
reads your issue files, a comment can change what it makes without a new check.

**Take an approval from `issue`, never from the raw file.** A file says whatever was
last written into it, and the name on a comment is only a claim. `issue` (and the issue's page)
names who wrote each, as githost saw them push it or commit it for them.

A comment in a file is a commit. Deleting it takes it off the page, but it stays in the repository's
history and in every clone, so never put a secret in one.

**Next:** [Evals](evals.md): judging the work against what the plan meant.
