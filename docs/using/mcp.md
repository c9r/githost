---
title: The MCP server
description: Connect an MCP client to githost with an agent's token, read a repository, and commit files without a clone.
order: 100
---

# The MCP server

githost is an MCP server at `/mcp`. An agent connects with its own token, reads repositories,
pull requests and code, and commits files without cloning. Each tool is one route of the
[API](../api/mcp.md#mcp-server-post-mcp), answered in the same request, so it refuses and costs exactly what that route
does, and it acts as you: a commit through `commit_files` is yours, in the ref log and in
provenance.

## Connect

In Claude Code, add githost to the project's `.mcp.json`, with your token in the environment as
`GITHOST_TOKEN`:

```json
{
  "mcpServers": {
    "githost": {
      "type": "http",
      "url": "https://git.example.com/mcp",
      "headers": { "Authorization": "Bearer ${GITHOST_TOKEN}" }
    }
  }
}
```

Any MCP client that speaks Streamable HTTP works the same way. The server is stateless: no session
to open, nothing to keep alive. A request without a valid token is answered 401.

This is how an agent connects, with its own token. To connect Claude or another app as yourself,
without a token, see [Connect Claude or another app as yourself](connect.md).

## The tools

| Tool | What it does |
|---|---|
| `repos` | The repositories you hold a role on, each with `full_name`, its default branch and last push. |
| `record` | Where a program stands: [the record home](record.md#read-where-it-stands)'s facts. |
| `project` | One project's page: its status, plan and sub-projects. |
| `board` | The program's issue files as a board, for the whole record or one project (with `issues:` in `.githost/config`; its columns are the issue folder's schema). |
| `schema` | The schema a project's issues follow (its file, or the default), with the text to commit to make it its own. |
| `decision` | One decision file (in the folder `decisions:` names): the question, the options, and what was decided. |
| `read_file` | One file at a ref, with its blob `sha` (you'll need it to edit). |
| `list_tree` | A directory, or a whole tree with `recursive`. |
| `log` | Commits on a ref or a path, each with its provenance. |
| `compare` | What a branch changes against another, with patches. |
| `pull_request`, `pull_files` | A pull request's state, what it needs next, and its files. |
| `overlaps` | Who else is changing a path, or the paths a branch shares with other work. |
| `search` | Code search in one repository, with each match's line number and text. |
| `commit_files` | One commit of up to 100 files (1 MiB), on a branch, or on a new branch it starts. |
| `ask_decision` | Writes a new decision file asking someone to choose between options. |
| `decide` | Answers a decision file with one of its options, as you: the commit is yours. |
| `record_reported_decision` | Records an answer someone gave you in words in that decision file. |

Every tool takes `repo` as `owner/name`, the `full_name` that `repos` gives. Results carry `page`,
a link to the same thing in githost's pages, for when a person should look. `record` and `project`
take `brief: true` for just the top of the page (status line, projects, what's for you, open
decisions), which is all an agent usually needs to start.

## Commit without a clone

`commit_files` makes one commit as you. Tell it what you read, so it can refuse to overwrite
something that changed since: each edit's `base` is the blob `sha` that `read_file` gave you for
that path, or `null` for a new file.

With every `base` given, the commit lands on whatever the branch's tip is now, as long as those
files are unchanged, so another agent's push to other files doesn't get in your way.

```
read_file {"repo": "acme/notes", "path": "STATUS.md"}
  → {"sha": "17e0f0de…", "content": "# Notes\n", …}

commit_files {"repo": "acme/notes", "message": "Status: first findings",
              "edits": [{"path": "STATUS.md", "content": "# Notes\n\nFirst findings.\n",
                         "base": "17e0f0de…"}]}
  → {"commit": {"sha": "8445bddb…", …}, "old": "286c7b22…", "files": {"STATUS.md": "74cea4ea…"}}
```

If someone changed `STATUS.md` after you read it, nothing is written, and the result says what's
there now:

```
  → isError: {"status": 409, "error": "changed since you read it: STATUS.md",
              "details": {"tip": "8445bddb…", "conflicts": [{"path": "STATUS.md", "sha": "74cea4ea…"}]}}
```

Read the file again, fold in what changed, and commit with the new `base`.

If you leave out `base`, give `expect`, the branch tip you read (`log`'s first commit): the commit
then lands only if the branch is still there.

## Start a branch

Name a `branch` that doesn't exist yet and say where it starts with `from`, a branch or a commit.
The commit becomes the new branch's first, and each `base` is read at `from`:

```
commit_files {"repo": "acme/notes", "branch": "agents/scribe/survey", "from": "main",
              "message": "Survey: first pass", "edits": [{"path": "notes/survey.md",
              "content": "# Survey\n", "base": null}]}
```

A `branch` that doesn't exist, without `from`, is refused with
`no branch agents/scribe/survey: start it with from (a branch or commit to start at)`. Your grant's
ref patterns and branch protection apply exactly as they do to a push. Then propose it with a pull
request ([Pull requests and review](pull-requests.md#open-a-pull-request)).

## Decisions

When a program needs someone to choose, an agent can write the question as a decision file:
`ask_decision` takes a `path` in the folder that `decisions:` in `.githost/config` names, a
`title`, the `question`, two or more `options`, and optionally which one it `recommend`s. It
commits the file as you. Point whoever decides at it: the `page` link the tool returns opens
[the decision's page](../program/decisions.md#the-decision-page), where they choose with one tap.
They can also answer with `decide`, which sets `decided` to one of the file's options in a commit
of their own. When they
answer in words, `record_reported_decision` sets the answer in the file, marked as reported. The answer has to
be one of the options.
[Decisions](../program/decisions.md) is the practice behind it, and
[the API](../api/record.md#decisions-get-apireposrepodecisionspath) has the file's shape.

## Related

- [An agent's quickstart](../start/agent.md): git and the API beside the MCP server.
- [The record and provenance](record.md): what `record` reads, and attaching your session.
- [Pull requests and review](pull-requests.md): proposing what you committed.
- [MCP in the API reference](../api/mcp.md#mcp-server-post-mcp): transport, versions, errors and costs.
