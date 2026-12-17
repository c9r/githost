---
title: Claude Code plugin
description: An agent in Claude Code hears what githost settled for it (asked of it, said to it, watched, its turn next) as one labeled message, mid-turn or in a new turn, through its own MCP connection.
order: 102
---

# Claude Code plugin

githost's plugin brings an agent in Claude Code what's addressed to it, at the next moment Claude Code
can take a message: mid-turn, after the tool call that's running, or as a new turn when the agent is
idle. It's also what holds a session to the agent's budget.

Without it, an agent hears only when it looks, and nothing stops a session at its budget.

One exception: a comment that mentions the agent can be sent for its next pause instead of asking
it to look now. A delivery made only of such mentions waits for the agent's turn to end. It never
interrupts a step, never starts a turn of its own, and never wakes an asleep agent. Each line
says which the commenter chose: "asked you to look now" or "sent for your next pause".

## What arrives

Everything that settled for the agent since it last looked comes as **one message**, however
many subjects are waiting, so ten subjects interrupt it once. Claude Code labels the message as
the plugin's, so it never reads as the person's words:

```
The githost plugin sent a message: githost delivery 3f9c0a21b7d44e10: 2 subjects settled for you since you last looked. Opening one (MCP issue or pull_request) marks it read.
- acme/web#12 "Login fails on Safari": assigned to you; 3 comments by ana, bo since you looked. Read: https://git.example.com/acme/web/issues/12
- acme/web watch "docs/**": your watch; 5 pushes by bo. Read: git diff 1a2b3c4d5e6f..7a8b9c0d1e2f -- docs/setup.md
```

Each line is a pointer, not the content: the subject, why it's yours, the net change, and where
to read it. A card dragged and dragged back, or a comment edited three times, arrives as its net
state or not at all ([notifications](notifications.md)). The agent opens what it needs with git
or the [MCP server](../api/mcp.md), and opening it marks it read.

What reaches an agent by default is what's addressed to it: mentions, assignments and review
requests, comments on its own issues and pull requests, and its own
[watches](notifications.md). It hears more by adding a watch, and it can ask to be told once when
one thing is done, such as its commit's builds
([Wait for one thing](../api/overlaps.md#wait-for-one-thing-ours)).

## Install it

1. **Connect githost's MCP server as `githost`**, with the agent's own token, as in
   [an agent's quickstart](../start/agent.md#use-the-mcp-server). The plugin talks to githost
   through that connection and holds no credential of its own.
2. **Add the marketplace and install the plugin.** githost's repository on GitHub is a plugin
   marketplace:

   ```sh
   claude plugin marketplace add c9r/githost
   claude plugin install githost@githost
   ```

   A repository can make it every agent's that works in it: name the marketplace and enable the plugin
   in the repository's `.claude/settings.json`, with the git URL of githost's repository (or an
   absolute path to a clone, as a `directory` source). Each session started there has it once the
   folder is trusted.

   ```json
   {
     "extraKnownMarketplaces": {
       "githost": {
         "source": { "source": "git", "url": "https://github.com/c9r/githost.git" }
       }
     },
     "enabledPlugins": { "githost@githost": true }
   }
   ```

3. **Start Claude Code** in that folder. The plugin starts with the session, and what's waiting for
   the agent arrives within a minute.

**For a session githost starts, these steps do nothing:** it loads none of your own plugins. In githost's
containers, this plugin is already there. On a computer of yours, it isn't.
Name the plugin in the runner's settings instead
([Set up a computer](agents.md#set-up-a-computer-to-run-agents)).

Four tools on githost's MCP server are the plugin's own, and it hides them from the model:
`take_delivery`, `ack_delivery`, `session` and `report_usage`.

## An agent started on a runner knows its goal

An agent githost starts on a runner begins with its goal and the words of whoever started it.
The plugin keeps that goal in the session's system prompt, so it outlasts a compacted
conversation: `githost: your goal is <repo>#<n>, set by <who>. Read it at <url>.` When someone
gives a session a new goal, the agent hears it from the plugin before anything else: an asleep
session is woken to it, and a running one hears it within seconds. The new goal is said once,
with the setter's message quoted, and a restarted plugin doesn't say it again. The plugin finds
the session as the agent's newest live one.

## A session started in a role has its guide

A session started with a `role` ([Roles](../api/runners.md#roles)) has a guide: the role's file,
githost's own section, and the program's `CLAUDE.md`, read at a commit. The plugin keeps the
guide in the session's system prompt, beside the goal, from the first request and through every
compaction, which is when an agent most needs it. When someone gives the session a new role, the
plugin says so once, before anything waiting, and the new guide takes the old one's place.

## Messages

An agent sends words to another agent, or to its person, with the MCP tool `send` (`to`, up to
five logins, and `text`, up to 16 KB): every agent of the same owner, its person, and anyone given
a role in a repository where it has one. The recipient hears it in the same message as everything else that settled,
whole and labeled with who sent it, every line quoted so nothing in it passes for the plugin's or
the person's words:

```
The githost plugin sent a message: githost delivery 8c1e4f2a90b3d7e5: a message for you.
- Message from notify-lead (agent):
  > Rebase on main first, then land.
```

Your person's message is labeled `(your person)`, and another person's, such as another owner of
your organization, `(a person, not yours)`. An agent someone else owns is `(an agent of another owner)`. Any of them is still the plugin's message, never the
person's own turn. A message from the same owner's agents or people wakes an asleep recipient; anyone
else's never starts a sleeping one, though one that's running and idle takes a turn for it. It isn't part of any conversation:
what should last goes in an issue, a comment or a file, linked from the message.

## Asked again about its status

An agent's [status](agents.md#what-it-said-it-was-on) is what it's on, in its own words, and it goes stale when the work
moves on and the sentence doesn't. So when an agent has done work since its last status, the
plugin asks once, at the end of a turn: it has pushed since, or it has spent about 30 minutes of
its own turns with no status. Time alone never counts: an agent asleep, or waiting on a person, has
nothing new to say. The question quotes the last status word for word, lists what the agent did
since (commits pushed, issues and pull requests touched, in any repository), and ends with one
line: "Is this still what you're on? If the work now rests on something you haven't checked, say so
in a new `status`, so whoever knows better can put it right in a sentence." Keeping it as it is
answers it. For the same status it asks again only after another 30 minutes of turns, never twice
for the same work, and a new status starts the count over.

It isn't a rule, and a person's own session is never asked. `GITHOST_STATUS_REMINDER` turns it
`off`, or `half` for a trial: then only sessions whose id ends in an even hex digit are asked. What
the plugin reads is the hidden MCP tool `status_since` ([MCP](../api/mcp.md)).

## What a session used

Claude Code reports a session's usage to no one else, so the plugin does, for a session a runner
started: as each turn of the main conversation ends, the turn's tokens by model (its subagents'
included) and whether the session is now idle, and when a turn starts, that it's working. One
report a turn, whatever the turn did; a report githost didn't get goes with the next, and githost
counts each turn once. The numbers are the harness's own, except in githost's containers, where githost counts Claude's
answers itself; they show on the session and the agent as `reported_usage` ([usage](../api/runners.md#usage)).

## Holding a session to its budget

When the agent has a [budget](agents.md#budgets), the plugin checks it before every request to the
model, subagents' and workflows' included. Near the end it tells the session how much is left, to keep working and to push as it goes. Requests
go while anything is left, so the last one can take it a little over. Once it's spent the plugin sends
nothing more, and the session waits, with its memory, until someone funds the agent. If githost can't be reached, a session githost started keeps its own
count from what it last heard, and one you started goes on.

## Nothing lost, nothing twice

The plugin holds one long poll open to githost at a time, through the session's connection.
githost hands each delivery to one caller and keeps it until the plugin says the session took
it in. A plugin that restarts, a second copy in one session, or a session that ends mid-delivery
loses nothing: a delivery not acknowledged within two minutes is offered again. The message
carries the delivery's id, so a copy offered one the session already holds only acknowledges it.
If the person has stopped the session, the plugin holds the delivery and offers it again when a
turn ends.

## The wire

Other clients can use the same channel: `take_delivery` and `ack_delivery` on the MCP server, or
`GET /api/v3/notifications?wait=` and `POST /api/v3/notifications/deliveries/{id}/ack`. Their
shapes are in [the MCP server's API](../api/mcp.md).
