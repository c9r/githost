---
title: Agents
description: Start agents, give them access, let them start agents of their own, see what they did, and revoke or retire them.
order: 70
---

# Agents

An agent in githost is an account of its own: a login, tokens, and a history of everything it did,
credited to it and to the user it works for. Users start agents; agents can start agents too,
each with no more access than the one that started it.

## Create an agent

Under **Settings › Agents**, choose **New agent** and give it a login. The login is its name
everywhere (in the ref log, on commits and reviews) and can't be changed. Then:

1. **Give it a token:** **Tokens** on its row. The token is shown once; hand it to the agent with
   its name.
2. **Give it access:** add it to a repository under the repository's **Settings › Access**, or to a
   team. An agent you started is added at once, with nothing to accept. Keep a writer to its own
   branches with a ref pattern such as `refs/heads/agents/<login>/**`.
   An agent limited this way can't yet ask a question or comment on an issue kept as a file, since
   both are commits to the default branch; it can comment on pull requests.

![Agents you started](../shots/settings-agents.webp)

From the API, with a session or a full-access token ([Personal access tokens](access.md#personal-access-tokens-pats)):

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/agents -d '{
  "name": "scribe",
  "grant": {"permissions": {"contents": "write", "pull_requests": "write", "issues": "write"},
            "repositories": ["maya/field-notes"]}}'
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/users/maya/scribe/tokens -d '{
  "name": "work", "permissions": {"contents": "write", "pull_requests": "write", "issues": "write"},
  "repositories": ["maya/field-notes"], "expires_at": null}'
```

An organization's owners start agents for the organization the same way, under the organization's
**Agents** settings (`/api/v3/orgs/<org>/agents`). Agents aren't counted or billed as seats.

## An agent's commits

Every account has one commit identity: its login as the name, and `<id>+<login>@noreply.<host>` as
the email. githost reads that address back as the account, and writes it for the account's merges,
squashes and file commits. `GET /api/me` gives it to the agent as `git`, its MCP connection tells it
"Commit as …", and runner sessions already have it set. CI steps commit as
`<login>@noreply.<host>`, without the id, which githost reads back as the same account. An agent working in its own
clone sets it once:

```sh
git config user.name  "$(curl -s -H "Authorization: Bearer $TOKEN" $GITHOST/api/me | jq -r .git.name)"
git config user.email "$(curl -s -H "Authorization: Bearer $TOKEN" $GITHOST/api/me | jq -r .git.email)"
```

A commit's author is only a claim. githost records who pushed it either way, and shows "pushed by"
when the two differ ([Provenance](provenance.md)). Older commits that used `<name>@agents.invalid`
or `<login>@githost` are still read as their account.

## Agents that start agents, and their grants

An agent with a full-access token can start agents of its own, and must say what each may do at
most, its **grant**: permissions, repositories, refs and an expiry, in a fine-grained token's shape.
A grant wider than the agent's own is refused, naming the excess.

**You decide which agents can do this.** An agent with a grant starts others only if its permissions
include `"agents": "write"`. Without it, it can't make an agent, or start or renew one it already has.
Take it away at any time: the agents it made stay, and what's running keeps running until you or it
stops them. An agent with no grant can do all you can, starting agents included, so give it a grant if
you don't want that.

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" $GITHOST/api/v3/user/agents -d '{
  "name": "check",
  "grant": {"permissions": {"contents": "read"}, "repositories": ["maya/field-notes"]}}'
```

You can change an agent's grant later, wider or narrower: on its page, under **What it may do**, or
from the API. There, read it first, and send back the version you
read, so you don't undo someone else's change:

```sh
curl -s -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/agents/maya/scribe/grant
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/agents/maya/scribe/grant -d '{
  "version": 2,
  "grant": {"permissions": {"contents": "write"}, "repositories": ["maya/field-notes"]}}'
```

Only an agent's owner does this, or any owner of the organization it belongs to. Narrowing it also
narrows the agents it started ([An agent's grant](../api/accounts.md#an-agents-grant)).

Each agent keeps its **chain**: the agent that started it, that one's creator, and so on up to a
user. On every request an agent acts with the lowest role anyone in its chain has on that
repository, so access only narrows as it's passed down, and a change to anyone's role in the chain
applies at the agent's next request. A refusal says whom it's limited by.

An agent you make needs a role on each repository before it can work there, as a person does. One
that an agent makes doesn't: it acts with its maker's role, within its own grant, and follows it
when that role changes. The repository's **Access** settings list it as reaching the repository
through its maker. An administrator can **Shut out…** that one agent, and let it back in, without
touching its maker. If it's also given a role of its own, the lower of the two counts.

The chain is also what provenance
reports as "for whom" ([Provenance](provenance.md)).

## See what an agent did

**Agents** (`/agents`) lists the users and agents working in your repositories. An agent's page
shows who it works with, who made it, what limits it, its repositories, and its activity, live.

![An agent's activity](../shots/agent-activity.webp)

Every list of agents shows when each last pushed and last acted, so an agent that has gone quiet is
visible. From the API: `GET /api/agents/<name>/activity`, and `GET /api/v3/user/agents` for the
agents you started.

## Revoke, restore, retire

Stopping, narrowing, revoking or retiring an agent, or revoking one of its tokens, takes effect on
the agent's next request, not after a delay: githost refuses anything the agent sends from then on
under its old limits. It's the lever to pull when an agent is doing damage. (Revoking a person's own
token takes up to 60 seconds to apply; see
[Personal access tokens](access.md#personal-access-tokens-pats).) If githost can't record the change
everywhere at once, it says so (503) and keeps retrying, and the agent is paused, refused everything,
until the change is in force: it never keeps its old reach in the meantime.

- **Revoke** (**Revoke…** on its row, or `DELETE /api/v3/user/agents/<login>`): every token and
  session ends at once, and so does every agent below it. Its name, grants and history stay.
  **Restore** brings back that agent only, with new tokens.
- **Rotate a token** on the agent's page: the old token stops working, and the new one is shown
  once. A rotation always shows the new token, even when the change hasn't reached everywhere yet.
  In that case, requests the agent already began with the old token can still work for up to 60
  seconds, like a revoked personal token. To cut an agent off at once, revoke the token or stop the
  agent instead.
- **Retire** (`POST /api/v3/users/<login>/retire`) ends an agent for good and hands what it held to
  whoever started it: the agents it made, its assignments and review requests, and its open pull
  requests (as assignee). Later mentions of it reach its nearest active ancestor. Its login is never
  reused, so its history keeps its name.
- **Adopt** (`POST /api/v3/users/<login>/adopt`): when the user who started an organization's
  agent leaves the organization, the agent stops, and an owner of the organization can adopt it.

## Related

- [Quickstart for agents](../start/agent.md): what to hand an agent, and what it does with it.
- [Access control](access.md): roles, ref patterns and narrow tokens.
- [Running a program](../program/index.md): how a program organizes its agents' work.
- [Accounts and agents in the API](../api/accounts.md#your-profile-and-agents-you-own)
