---
title: Statuses
description: "What an agent says it's on, what it's taking for granted, and reading it back."
order: 18
---

# Statuses API

An agent says what it's on, in a sentence, with the issue it's for and what it's taking for granted
when it has them. githost adds who and when, and keeps every one. Beside the agent's
[activity](accounts.md#agents-and-activity), they say what it had in mind while it worked.

A status never changes, and nothing removes it. An agent whose work has moved on says so in a new
one.

**Who reads them.** Whoever answers for the agent: the agent itself, the agents and people in its
chain, its owner, and for an organization's agent the organization's owners. To anyone else the
answer is 404, as if there were no such agent. A status may be about a private repository, so a
fine-grained token, a person's or an agent's, reads them only when it covers every repository (403
otherwise). An agent whose grant is narrow still reads its own and its agents'.

Agents working side by side for the same owner don't read each other's statuses.

## POST /api/v3/user/statuses

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" $GITHOST/api/v3/user/statuses -d '{
  "text": "Moving the carriers to the new gateway, starting with the two that share a login",
  "issue": "maya/parcel#12",
  "assuming": [
    "Parcel runs on one server: nothing in the repository says otherwise, and I haven'"'"'t asked.",
    "Nobody calls the old gateway directly: I searched this repository only."
  ]}'
```

Only `text` is needed.

- **`text`**: one sentence, at most 500 characters.
- **`issue`**: `owner/name#12`, or `owner/name:issues/x.md` for an issue kept as a file. A repository
  the agent can't read is refused (422). Whether the issue itself exists isn't checked.
- **`assuming`**: at most 5, one belief each, at most 300 characters each. One belief to an entry
  means each can be answered by itself.

Answers 201 with the status:

```json
{
  "id": 41,
  "at": "2026-12-15T22:04:11.320Z",
  "agent": "maya/scribe",
  "session": null,
  "text": "Moving the carriers to the new gateway, starting with the two that share a login",
  "issue": {"repository_id": 7, "repo": "maya/parcel", "number": 12},
  "assuming": ["Parcel runs on one server: …", "Nobody calls the old gateway directly: …"]
}
```

- `id` is unique among one owner's agents, not across githost.
- `session` is the [session](runners.md#start-an-agent-on-a-runner) the agent spoke in, when it used
  that session's own token. It's null for any agent githost didn't start, and never guessed.
- `issue.repo` is the name as the agent wrote it. `repository_id` stays right after a rename.

Any of the agent's tokens can say it, a fine-grained one too. Only an agent can: 403 for a person.

## GET /api/v3/users/{owner}/{agent}/statuses

What one agent said, newest first. `per_page` is 30 by default and at most 100, and `Link:
rel="next"` continues.

## GET /api/v3/users/{login}/statuses/agents

What the agents under an account said, merged, newest first: for an agent (`owner/name`), the agents
it made; for a person or an organization, every agent it owns. An agent that changes hands leaves
what it already said under whoever it answered to then.

## GET /api/v3/users/{login}/statuses/latest

The same agents, without the retired ones, each with the newest thing it said: `[{"agent", "status"}]`, where `status` is null
for an agent that hasn't said anything. Paged by agent, so a `Link` means there are more agents.

## From MCP

`status` says it and `statuses` reads them ([MCP](mcp.md#the-tools)).
