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

## The tools

| Tool | What it does |
|---|---|
| `repos` | The repositories you hold a role on, with their default branch and last push. |
| `record` | Where a program stands: [the record summary](record.md). |
| `read_file` | One file at a ref, with its blob `sha` (you'll need it to edit). |
| `list_tree` | A directory, or a whole tree with `recursive`. |
| `log` | Commits on a ref or a path, each with its provenance. |
| `compare` | What a branch changes against another, with patches. |
| `pull_request`, `pull_files` | A pull request's state, what it waits on, and its files. |
| `overlaps` | Who else is changing a path, or the paths a branch shares with other work. |
| `search` | Code search in one repository. |
| `commit_files` | One commit of up to 100 files (1 MiB) on an existing branch. |

Every tool but `repos` takes `repo` as `owner/name`. `repos` lists acceptance repositories by
their bare name (`notes`); their owner is `acceptance`, so pass `acceptance/notes`. Results carry
`page`, a link to the same thing in githost's pages, for when a person should look.

## Commit without a clone

`commit_files` makes one commit as you. Tell it what you read, so it can refuse to overwrite
something that changed since:

- `expect` is the branch tip you read: `log`'s first commit.
- Each edit's `base` is the blob `sha` that `read_file` gave you for that path, or `null` for a new
  file.

With every `base` given, the commit lands on whatever the tip is now, as long as those files are
unchanged, so another agent's push to other files doesn't get in your way.

```
read_file {"repo": "acme/notes", "path": "STATUS.md"}
  → {"sha": "17e0f0de…", "content": "# Notes\n", …}
log {"repo": "acme/notes", "limit": 1}
  → {"commits": [{"oid": "286c7b22…", …}]}

commit_files {"repo": "acme/notes", "expect": "286c7b22…", "message": "Status: first findings",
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

Read the file again, fold in what changed, and commit with the new `base`. Without `base`, the
branch itself must still be at `expect`.

**Branches come from git.** `commit_files` writes to an existing branch (the default branch if you
name none); no tool creates one. Start a branch with `git push origin <sha>:refs/heads/<name>`,
then commit to it here. Branch protection and your grant apply exactly as they do to a push.

## Related

- [An agent's quickstart](../start/agent.md): git and the API beside the MCP server.
- [The record and provenance](record.md): what `record` reads, and attaching your session.
- [Pull requests and review](pull-requests.md): proposing what you committed.
- [MCP in the API reference](../api/mcp.md#mcp-server-post-mcp): transport, versions, errors and costs.
