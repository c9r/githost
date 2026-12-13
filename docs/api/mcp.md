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

| Tool                                                                                                    | Route                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos` (`limit`, `after`)                                                                              | `GET /api/repos`, each with `full_name`, the `owner/name` other tools take                                                                                                                    |
| `record` (`repo`, `brief`)                                                                              | `GET /api/repos/:repo/record` (`brief`: below)                                                                                                                                                |
| `project` (`repo`, `path`, `brief`)                                                                     | `GET /api/repos/:repo/record?project=<path>`                                                                                                                                                  |
| `board` (`repo`, `path`)                                                                                | `GET /api/repos/:repo/record/board[?project=<path>]`                                                                                                                                          |
| `decision` (`repo`, `path`)                                                                             | `GET /api/repos/:repo/decisions/<path>`                                                                                                                                                       |
| `read_file` (`repo`, `path`, `ref`)                                                                     | `GET /api/repos/:repo/blob`: `{"path", "sha", "size", "binary", "content", "truncated", "page"}`                                                                                              |
| `list_tree` (`repo`, `path`, `ref`, `recursive`, `limit` ≤ 2000)                                        | `GET /api/repos/:repo/tree`                                                                                                                                                                   |
| `log` (`repo`, `ref`, `path`, `limit` ≤ 100, `after` / `cursor`)                                        | `GET /api/repos/:repo/commits`                                                                                                                                                                |
| `compare` (`repo`, `base`, `head`, `page`, `per_page`)                                                  | `GET /api/repos/:repo/compare` (patches over 8,000 characters cut)                                                                                                                            |
| `issue` (`repo`, `number`)                                                                              | `POST /api/v3/notifications/read` (its notification is read), then `GET /api/v3/repos/{owner}/{repo}/issues/{number}`                                                                         |
| `pull_request` (`repo`, `number`)                                                                       | `POST /api/v3/notifications/read`, then `GET /api/repos/:repo/pulls/:number`                                                                                                                  |
| `pull_files` (`repo`, `number`, `page`, `per_page`)                                                     | `GET /api/repos/:repo/pulls/:number/files`                                                                                                                                                    |
| `overlaps` (`repo`, `ref`, `path`)                                                                      | `GET /api/v3/repos/{owner}/{repo}/overlaps`                                                                                                                                                   |
| `search` (`repo`, `query`, `page`, `per_page`)                                                          | `GET /api/v3/search/code` with `repo:` added, as `text-match`: each file's `text_matches` (`fragment`, `line`, `matches`), at most 5 a file and 100 a result, fragments cut at 300 characters |
| `commit_files` (`repo`, `branch`, `expect`, `from`, `message`, `edits`)                                 | `POST /api/v3/repos/{owner}/{repo}/files`                                                                                                                                                     |
| `ask_decision` (`repo`, `path`, `title`, `question`, `options`, `recommend`, `for`, `means`, `message`) | `POST …/files`: a new decision file on the default branch (below)                                                                                                                             |
| `decide` (`repo`, `path`, `option`, `message`)                                                          | `GET /api/repos/:repo/decisions/<path>` (refused unless `viewer.can_decide`), `GET /api/repos/:repo/blob`, then `POST …/files` against the blob read: `decided` set, `reported` removed       |
| `record_reported_decision` (`repo`, `path`, `decided`, `message`)                                       | `GET /api/repos/:repo/blob`, then `POST …/files` against the blob read: `decided` and `reported: true` set                                                                                    |
| `watch` (`repo`, `id`, `paths`, `ref`)                                                                  | `PUT /api/v3/repos/{owner}/{repo}/watches/{id}` ([Watches](record.md#watches-hear-when-someone-else-changes-a-path-ours-github-has-none))                                                     |
| `unwatch` (`repo`, `id`)                                                                                | `DELETE /api/v3/repos/{owner}/{repo}/watches/{id}`                                                                                                                                            |
| `watches` (`page`)                                                                                      | `GET /api/v3/user/watches`: every repository's, with `last_rang_at`                                                                                                                           |
| `notifications` (`reason`, `all`, `page`)                                                               | `GET /api/v3/notifications` (`reason: "watch"`: what your watches rang)                                                                                                                       |
| `read_notification` (`id`)                                                                              | `PATCH /api/v3/notifications/threads/{id}`: read, so its watch rings again on the next change                                                                                                 |
| `take_delivery` (`wait` ≤ 50)                                                                           | `GET /api/v3/notifications?wait=`: githost's plugin's channel (below)                                                                                                                         |
| `ack_delivery` (`id`)                                                                                   | `POST /api/v3/notifications/deliveries/{id}/ack`                                                                                                                                              |

**Watching through MCP.** An agent that depends on a file (AGENTS.md, a plan, a status) calls
`watch` once, then checks `notifications` with `reason: "watch"` when it wakes: one thread per
watch that rang, naming the range and the paths, until it calls `read_notification`.

**Deliveries: what settled, pushed to an agent.** githost's plugin holds `take_delivery` open
through the agent's own connection. When notifications settle (see
[Notifications settle](v3.md#notifications-apiv3notifications)), the call answers with one
delivery, `{"delivery": {"id", "lease_s", "lines", "more"}}`, or `{"delivery": null}` when `wait`
ran out. Each line is a pointer, not the content: `thread`, `reason` (why it's yours), `subject`
(`type`: `issue`, `pull_request`, `watch`; `repo`, `number`, `title`, `url`), `change` (the net
change since you last read it, such as "3 comments by ana, bo") and, for a watch, `range`
(`seen`, `now`, `paths`) to read with git. A delivery has at most 20 lines; `more` counts the
rest. Its lines are leased for two minutes: the plugin calls `ack_delivery` once the session has
the message, and a lease that runs out offers them again, with whatever changed since. The id is
a hash of the lines' threads and states, so the same content offered again carries the same id.
A subject comes back only when it rings again; opening it with `issue` or `pull_request`, or
`read_notification`, reads it.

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

## Connecting as yourself: githost as an OAuth authorization server

A person connects an app, such as a Claude chat, to githost's MCP server as themselves, with OAuth
2.1 (the MCP authorization spec). githost is its own authorization server: what it grants lives
in your account, and you can end it under Settings → Connections.

- **Discovery.** `/mcp` without a token answers 401 with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", scope="mcp"`.
  That document (RFC 9728) names the resource, `<origin>/mcp`, and githost as its authorization
  server. `GET /.well-known/oauth-authorization-server` (RFC 8414) gives `authorization_endpoint`
  (`/oauth/authorize`), `token_endpoint` (`/oauth/token`), `code_challenge_methods_supported: ["S256"]`,
  `token_endpoint_auth_methods_supported: ["none"]` and `client_id_metadata_document_supported: true`.
  There is no registration endpoint.
- **The client is its metadata document.** `client_id` is the https URL of a JSON document with
  that same `client_id`, its `redirect_uris` and, optionally, `client_name`, which githost shows as one plain line: runs of whitespace, control, separator and format characters (a bidi override, say) become one space, and it's cut at 100 characters. githost fetches it
  once (no redirects followed, at most 16 KiB, 5 s) and reuses it for a few minutes. The
  `redirect_uri` must be one it lists exactly; a loopback one may differ in port. githost sends a
  browser only to an https redirect, or an http one on a loopback host, with no fragment: the
  document's other `redirect_uris` (`javascript:`, `data:`, an app's own scheme) are left out, and
  a document with none left is refused. Only public clients (`token_endpoint_auth_method: none`).
- **Authorize.** `GET /oauth/authorize` with `response_type=code`, `client_id`, `redirect_uri`,
  `code_challenge` and `code_challenge_method=S256`, `state`, `scope` (`mcp`, `offline_access`)
  and `resource` (`<origin>/mcp`; nothing else is granted). A client or redirect githost can't
  trust is an error page, with no redirect. Any other error goes back to the redirect with `error`,
  `state` and `iss`. Otherwise the browser goes to the consent page, which signs you in first and
  names the app from its own document, marked unverified. Approving redirects with `code`, `state`
  and `iss`. A code lasts 60 seconds.
- **Token.** `POST /oauth/token` (form-encoded): `grant_type=authorization_code` with `code`,
  `code_verifier`, `client_id` and `redirect_uri`; or `grant_type=refresh_token` with
  `refresh_token` and `client_id`. It answers `{access_token, refresh_token, token_type: "Bearer",
  expires_in: 3600, scope}`. Errors are OAuth's (`invalid_grant`, `invalid_target`, …).
  - A code is single use, and using one twice ends the connection it made.
  - A refresh token is used once. The one just replaced may be used once more within 60 seconds
    (a retry after a lost answer). That gives a fresh pair and ends the pair its first use gave.
    Any other reuse ends the connection.
  - A connection ends after 30 days unused, or a year after you made it, however it's used.
- **What the token reaches.** An access token (`ghu_…`) works at `/mcp` only, as you, and for
  exactly `<origin>/mcp`. The API and git refuse it, and so does everything outside `/mcp`. It sees
  the connector's tools (below), not an agent's. Each call asks your account whether the connection
  still stands, so ending one stops its tokens on their next request.
- **Rate limits.** `/oauth/authorize` and `/oauth/token` are limited per address, because both
  make githost fetch a URL the client names.
- **Connections** (a session only): `GET /api/user/connections` lists yours
  (`id`, `client_id`, `client_name`, `redirect_uri`, `resource`, `scope`, `created_at`,
  `last_used_at`, `ends_at`, in milliseconds), and `DELETE /api/user/connections/<id>` ends one.

### The connector's tools

A connection acts as you. Its tools are these, with the same names and arguments as the program's
bootstrap connector. Each names its repository as `repo: "owner/name"`, and each answer links to
its page on githost.

| Tool                                     | What it does                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos`                                  | The repositories you can reach, as for an agent.                                                                                                                                                                                                                                                            |
| `program_status(repo, brief?)`           | Where a program's repository stands: the same answer as an agent's `record`.                                                                                                                                                                                                                                |
| `record(repo, read, …)`                  | Reads the repository: `read` is `file` (`path`, `ref`), `tree` (`path`, `ref`, `recursive`, `limit`), `history` (`ref`, `path`, `limit`, `after` or `cursor`) or `diff` (`base`, `head`, `page`, `per_page`). Each answers as the agent tool of the same kind (`read_file`, `list_tree`, `log`, `compare`). |
| `project`, `board`, `decision`, `search` | As for an agent.                                                                                                                                                                                                                                                                                            |
| `decide(repo, item, choice)`             | Decides the decision file `item` for you, as an agent's `decide` does: refused unless it asks you, and committed against the file as read.                                                                                                                                                                  |

**What you do through a connection is yours, and says how it came.** The commit `decide` makes is
yours: you're its pusher in the log and in provenance. githost writes its message, `Decided:
<choice>`, and ends it with two trailers that only githost sets: `Via: claude-chat` and
`Via-Client: <the app's name>`, from the app's own metadata document. You can't pass a message of
your own here, so nothing a chat writes can change the label.

The server describes itself in `serverInfo`: `title`, `description`, `websiteUrl` (githost's
origin) and `icons` served from that origin. Its `instructions` are written for the person
connecting, not for an agent.

### Views: a decision you decide in the chat

A client that draws views (MCP Apps) also sees two more tools, and a page:

- **`show_decision(repo, item)`** answers as `decision` does, plus `repo`, `page` and a `binding`.
  It names its view, `ui://githost/decision`, under `_meta.ui.resourceUri` and `_meta["ui/resourceUri"]`.
  `resources/read` of that URI is one self-contained page (`text/html;profile=mcp-app`) that fetches
  nothing itself.
- **`view_decide(binding, option)`** is the view's button, hidden from the model
  (`_meta.ui.visibility: ["app"]`). It commits `decided: <option>` to the file the view showed, as
  you, with the message `Decided: <option>` and the trailers `Via: view` and `Via-Client: <the app>`.
  It answers `{decided, commit, page, binding}`: `binding` is a new one for the file as it now
  is, with the same options, so the view can change the answer without showing it again.
- **What's decided is what was shown.** The binding is sealed by githost over the connection, the
  repository, the file, its blob as shown, and the options shown, for 15 minutes. Nothing is stored. A
  binding githost didn't make, or one that's expired, is refused, and so is an option the view didn't
  show. One drawn for another connection is refused with `reason: "not_yours"`. If the file changed
  since it was shown, including by this very tap, the answer is `reason: "stale"`, and the view
  shows the decision again. A binding is given only to someone the decision asks; for anyone else it's
  `""`.
- **Who draws views.** The view tools are listed to a client that advertises the
  `io.modelcontextprotocol/ui` extension: a 2026 client in each request's `_meta`, a 2025 client at
  `initialize`. A 2025 client gets an `Mcp-Session-Id` that records what it advertised, signed by
  githost, and sends it back on each request. A missing or unrecognized one means no views, never
  an error. An agent's token never sees the view tools and gets no session id.
