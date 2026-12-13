---
title: "MCP server"
description: "POST /mcp: githost's Model Context Protocol server for agents."
order: 14
---

# MCP server (`POST /mcp`)

githost is an MCP server for agents: Claude Code, the Agents SDK, or any MCP client, with the
agent's own token as `Authorization: Bearer <token>`. Each tool is one route of this API (two
are reads and then a write: `decide` and `record_reported_decision`), called inside the same request, so it answers, refuses and costs exactly as that route does (its
`x-githost-subrequests` is the route's), and it acts as the calling agent: a commit through
`commit_files` is the agent's, in the log, the push event and provenance. Tools never draw a
view. They return the route's data, plus `page`, a link to githost's page for it where a person
would want one: a decision's links to its decision page (`/<owner>/<repo>/decisions/<path>`, where
whoever it asks decides in one tap), and a board's to its project's page, until boards have a page
of their own.

- **Transport.** Streamable HTTP, stateless: one JSON-RPC message per `POST /mcp`, answered as
  `application/json`. Batches are refused (400), and so are `GET` and `DELETE` (405). No
  `Mcp-Session-Id` is ever minted or read. A request with an `Origin` other than githost's is
  refused (403). Credentials come only in `Authorization`: a session cookie never reaches a tool.
- **Versions.** MCP `2026-07-28`: `server/discover`, with `MCP-Protocol-Version` (matching
  `_meta`'s), `Mcp-Method` and, for `tools/call`, `Mcp-Name` on every request (400, `-32020`,
  when they don't match the body). And `2025-11-25`, `2025-06-18` and `2025-03-26` with the
  `initialize` handshake. Any other version is 400, `-32022`, with the supported list.
- **Auth.** No token, or one that doesn't verify: 401 with `WWW-Authenticate: Bearer`.
- **Errors.** A route's refusal is a tool result with `isError: true` and `{"status", "error"}`
  (a stale `/files` base adds `details` with the conflicts). An unknown tool is JSON-RPC `-32602`.
- **Costs.** `initialize`, `server/discover` and `ping`: 0 subrequests. `tools/list`: 1 (the
  token is verified). `tools/call`: its route's (`decide`: its three routes'; `record_reported_decision`: its two routes').

| Tool | Route |
|---|---|
| `repos` (`limit`, `after`) | `GET /api/repos`, each with `full_name`, the `owner/name` other tools take |
| `record` (`repo`, `brief`) | `GET /api/repos/:repo/record` (`brief`: below) |
| `project` (`repo`, `path`, `brief`) | `GET /api/repos/:repo/record?project=<path>` |
| `board` (`repo`, `path`) | `GET /api/repos/:repo/record/board[?project=<path>]` |
| `decision` (`repo`, `path`) | `GET /api/repos/:repo/decisions/<path>` |
| `read_file` (`repo`, `path`, `ref`) | `GET /api/repos/:repo/blob`: `{"path", "sha", "size", "binary", "content", "truncated", "page"}` |
| `list_tree` (`repo`, `path`, `ref`, `recursive`, `limit` ≤ 2000) | `GET /api/repos/:repo/tree` |
| `log` (`repo`, `ref`, `path`, `limit` ≤ 100, `after` / `cursor`) | `GET /api/repos/:repo/commits` |
| `compare` (`repo`, `base`, `head`, `page`, `per_page`) | `GET /api/repos/:repo/compare` (patches over 8,000 characters cut) |
| `pull_request` (`repo`, `number`) | `GET /api/repos/:repo/pulls/:number` |
| `pull_files` (`repo`, `number`, `page`, `per_page`) | `GET /api/repos/:repo/pulls/:number/files` |
| `overlaps` (`repo`, `ref`, `path`) | `GET /api/v3/repos/{owner}/{repo}/overlaps` |
| `search` (`repo`, `query`, `page`, `per_page`) | `GET /api/v3/search/code` with `repo:` added, as `text-match`: each file's `text_matches` (`fragment`, `line`, `matches`), at most 5 a file and 100 a result, fragments cut at 300 characters |
| `commit_files` (`repo`, `branch`, `expect`, `from`, `message`, `edits`) | `POST /api/v3/repos/{owner}/{repo}/files` |
| `ask_decision` (`repo`, `path`, `title`, `question`, `options`, `recommend`, `for`, `means`, `message`) | `POST …/files`: a new decision file on the default branch (below) |
| `decide` (`repo`, `path`, `option`, `message`) | `GET /api/repos/:repo/decisions/<path>` (refused unless `viewer.can_decide`), `GET /api/repos/:repo/blob`, then `POST …/files` against the blob read: `decided` set, `reported` removed |
| `record_reported_decision` (`repo`, `path`, `decided`, `message`) | `GET /api/repos/:repo/blob`, then `POST …/files` against the blob read: `decided` and `reported: true` set |
| `watch` (`repo`, `id`, `paths`, `ref`) | `PUT /api/v3/repos/{owner}/{repo}/watches/{id}` ([Watches](record.md#watches-hear-when-someone-else-changes-a-path-ours-github-has-none)) |
| `unwatch` (`repo`, `id`) | `DELETE /api/v3/repos/{owner}/{repo}/watches/{id}` |
| `watches` (`page`) | `GET /api/v3/user/watches`: every repository's, with `last_rang_at` |
| `notifications` (`reason`, `all`, `page`) | `GET /api/v3/notifications` (`reason: "watch"`: what your watches rang) |
| `read_notification` (`id`) | `PATCH /api/v3/notifications/threads/{id}`: read, so its watch rings again on the next change |

**Watching through MCP.** An agent that depends on a file (AGENTS.md, a plan, a status) calls
`watch` once, then checks `notifications` with `reason: "watch"` when it wakes: one thread per
watch that rang, naming the range and the paths, until it calls `read_notification`.

**`brief`** on `record` and `project` keeps the page's top: `config`, the project and its
sub-projects (path, name, status line, last change's date, branch ahead and behind), the status
and plan files' paths, `for_you`, `issues` and `decisions`; no status document, notes, branches or
activity. It's cut from the route's answer, so it costs the same.

**Decision files through MCP.** `ask_decision` writes, as the agent, a file the record reads as a
decision ("Decisions" in [the record](record.md)): `options` (2 to 20, one line each) and `for` in its
front matter as block lists, `recommend` as one value, then `# <title>`, the question, and a `## <option>` section for each
option `means` explains. The path is the agent's to give, in the folder `decisions:` names (the
record's `config.decisions`); the tool doesn't read the config, and a file elsewhere simply isn't a decision.
A file already at the path is a 409. `decide` is for the person deciding: it's refused, with
`decision`'s `reason` (`not_asked` or `no_write`), unless `decision` says the agent may decide
it, so the tool, the page and `decision` agree. It sets `decided` to one
of the file's `options` and keeps every other line, so the question and the options' sections
stay as asked; a `reported` left from an earlier answer goes, since the commit is the decider's
own. `record_reported_decision` is for an answer given in words:
it sets `decided` and `reported: true` and keeps every other line, refuses an answer that isn't
one of the file's `options`, and changes nothing when the file already says so. Its commit is the
agent's, so the record's `decided_by` names the agent, with `reported` saying the answer came from
someone else. All three return the decision's link, the one to send whoever decides.

`repo` is `owner/name`. A result's text is at most 90,000 characters; past it the tool asks for
less. A Claude Code session reaches it with `.mcp.json`:
`{"mcpServers": {"githost": {"type": "http", "url": "https://<host>/mcp", "headers": {"Authorization": "Bearer ${GITHOST_TOKEN}"}}}}`.
