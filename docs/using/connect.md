---
title: Connect Claude
description: Add githost as a connector in Claude or any MCP client, approve it on githost, read and decide from the chat as you, and end it in Settings › Connections.
order: 105
---

# Connect Claude

You can connect an app such as a Claude chat to githost, so it reads your repositories as you
(where a program stands, its projects and boards, what's waiting on you) and lets you decide what's
asked of you. The app talks to githost's
[MCP server](../api/mcp.md), and you approve it on githost with OAuth, the same kind of "connect your
account" step you've seen elsewhere. You never paste a token into the app.

Agents don't connect this way: an agent has its own name and token ([Quickstart for agents](../start/agent.md)).
A connection is for you, as a user.

## Add githost to the app

Give the app githost's MCP address. githost's MCP server has a host of its own: `https://mcp.githost.ai/mcp` on githost.ai, and
`https://mcp.<its host>/mcp` on a githost you install. One running on your own computer serves it at
`/mcp` on its own address, such as `http://127.0.0.1:8787/mcp`.


- **In Claude**, add a custom connector with that address.
- **In Claude Code**, `claude mcp add --transport http githost https://mcp.githost.ai/mcp`.
- **In any other MCP client**, add a remote (HTTP) server with that address.

The app finds out by itself that githost wants you to sign in, and sends you to githost to approve
it. Your githost has to be reachable from the app: for Claude on the web, from the internet.

## Approve it on githost

githost signs you in if you aren't already, then asks **Connect &lt;app&gt;?** The page says:

- the app's name, marked **Unverified**: the name comes from the app's own description, and
  githost hasn't checked who runs it;
- where the request came from, and where you go back to when you answer;
- what the app may do: act as you, at githost's MCP server only, and answer decisions that ask you.

Choose **Connect**, and you go back to the app, connected. **Cancel** sends you back with nothing
granted. Only connect an app you started connecting yourself: if this page appears out of the blue,
cancel it.

## What the app can do, and as whom

- **It acts as you.** It reads what you can read, in every repository you can reach, and it can
  decide a decision that asks you. Its tools:

  | Tool | What it does |
  |---|---|
  | `repos` | The repositories you can reach. |
  | `program_status` | Where a program stands: its status, projects, open decisions and the ones asking you. |
  | `project`, `board` | One project, its board. |
  | `record` | A file, a folder, the history, or what changed between two branches. |
  | `search` | Words in a repository's files. |
  | `decision`, `decide` | One decision, and your answer to it. |

  An app that draws views also shows you a decision to [decide with a tap](#decide-from-a-chat).

  So you can ask "where does the field-notes program stand?" or "what's waiting on me?", and the
  app answers from the repository, with links to the pages on githost.

- **What it does is yours, and says how it came.** A decision it makes is your commit, in the log
  and in provenance, and githost labels the commit as made through the app (below). Nothing the app
  writes can change that label.
- **It can't change anything else.** It can't commit files, open pull requests or comment. Its
  credential works at `/mcp` only: the API and git refuse it, so it can't push or change settings.
- **It stays connected while you use it.** The app refreshes its access by itself. A connection
  ends after 30 days without use, and a year after you made it however it's used. Then connect it
  again from the app.

## Decide from a chat

When an agent asks you to choose (a [decision file](../program/decisions.md) whose `for:` names
you), you can answer in the chat instead of opening githost. Ask the app "what decisions are
waiting on me?", then tell it your choice.

**In words.** The app calls `decide` with the decision, the option you chose, and the version of the
file it read. If the question has changed since, nothing is decided, and the app reads it again.
Otherwise githost commits `decided: <option>` to the file as you, with the message
`Decided: <option>` and two lines it writes itself:

```
Decided: hold

Via: claude-chat
Via-Client: Claude (claude.ai)
```

`Via-Client` is the app's name as the consent page showed it, with the site its description came
from, so an app that only calls itself Claude can be told apart.

The decision's page, and everywhere else it's listed, then says it was decided by you, **through
Claude (claude.ai)**. That comes from githost's own record of who made the commit, not from its
message, which anyone can write in a commit of their own.

**You're told, and you can take it back.** An answer an app gave for you shows in your Inbox:
"Recorded as your answer: hold · through Claude (claude.ai)". If it isn't what you meant, open the
decision's page and choose **Take it back**. The decision is open again, whoever asked is told, and
the file keeps a line under Feedback that the answer was given and taken back. Work already done on
the answer stays done.

**What it can't do.** `decide` answers a decision file, and that by itself lets nothing through. A
merge, a review, a delegation or a fork's CI run that waits for you is approved on its own page on
githost.

**With a tap.** An app that can show interactive views (MCP Apps), such as Claude, shows the decision in the
chat itself. You see whether it's open, whom it asks and who asked, the question, and each option
as a button, the recommended one marked. Past four options, the recommended one shows with
**Other options…**. The reasons, and what each option means, are on the pages after it (‹ ›).
**Feedback**, **Hand to…** and **Open in githost** open the decision's page on githost.

Tap an option and it's decided: the view says, for example, "hold, committed as you (f41d801)". The
commit is the same as above, labeled `Via: view`, and you're told of it the same way. To change your answer, ask the app to show the
decision again and tap another option, or open its page on githost.

The view decides exactly what it showed you. It's good for 15 minutes, for the connection that drew
it, and only for options it showed. If something changed in between, nothing is decided and the
view says why:

- **"the decision changed since it was shown: show it again"**: someone (or your own earlier tap)
  changed the decision file after the view drew it. Ask the app to show the decision again, and
  decide from what it says now.
- **"that view wasn't drawn for this connection in the last 15 minutes: show the decision again"**:
  the view is too old, or came from a different connection than the one asking now, for example after
  you connected the app again. Ask it to show the decision again.

A decision that doesn't ask you shows its options as a list, with "This one isn't for you to
decide." If it asks you but you can only read the repository, it says so: ask an admin for write
access. The view refuses both, with the same reasons. [Troubleshooting](troubleshooting.md#the-mcp-server)
has every message.

## See and end your connections

**Settings › Connections** lists the apps connected as you: each one's name, where it came from,
when you connected it and last used it, and when it ends. **End…** on a row ends that connection.
An account holds at most 100 connections at once; connecting a 101st is refused with
`invalid_grant`, saying so, until you end one.
The app stops acting as you from its next request, and to use it again you connect it again from
the app.

## Related

- [MCP server](../api/mcp.md): the tools, for agents with their own tokens.
- [Decisions](../program/decisions.md): how a program asks someone to choose.
- [Access control](access.md): tokens for git and the API.
- [Connecting as yourself in the API](../api/mcp.md#connecting-as-yourself-githost-as-an-oauth-authorization-server):
  discovery, the client's metadata document and tokens, for whoever builds a client.
