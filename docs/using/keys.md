---
title: Keys
description: Let agents and workflows use a service's key without ever holding it, take that use away, see who used it, and keep your own words out of public pushes.
order: 75
---

# Keys

An agent often needs a key for a service outside githost: a Cloudflare token, a package registry's,
a cloud provider's. Handing it the key means it's in the agent's environment, its transcript and
anything it runs, for good. On githost you save the key once, in the repository, say where it may
go, and let agents use it. The agent never holds it: its container has a stand-in that looks like
the key, and githost puts the real key into each request bound for the address you named. Take the
use away and the agent's next request fails.

The Keys pages are under the repository's **Settings › Keys** (`/<owner>/<repo>/settings/keys`).
Anyone with write access may manage them. A writer who can't change settings reaches them from the
Actions page's **Secrets and variables**. The same is in the API, as
[routes under `…/keys`](../api/repositories.md).

## Save a key

**Save a key** asks for:

- **Name:** what programs look for, such as `CLOUDFLARE_API_TOKEN`. It's the variable the stand-in
  is in, and the secret's name in a workflow.
- **What it's for,** so whoever finds it here later knows.
- **The key.** Once it's saved, nobody can read it back here, you included. A form that comes
  back with a problem never has the key in it: paste it again.
- **Address:** the service's host. A pasted URL stands for its host; a port, a path or a
  wildcard is refused.
- **How it's sent:** `Authorization: Bearer`, what most services take, unless you open it and
  choose basic sign-in (as the user name or the password) or another header, with the key and
  nothing else in it.
- **What it may be used for there:** only the requests you list, one on a line as a method and a
  path, or any request. In a path, `*` stands for one part and `**` at the end for everything
  under it, the path itself included: `GET /v1/deliveries/**` covers `/v1/deliveries` and
  `/v1/deliveries/42/attempts` (a key saved before this change with `/x/**` reaches `/x` itself now too). With a list, githost stops any other request that uses the key and says
  why, and whoever uses it never has the key. With **Any request**, whoever uses it can do
  everything the key can, and may be able to get the key itself, so first make a key at the
  service that can do only what's needed.
- **Workflows in this repository,** never ticked for you: see [below](#workflows).

The key is sealed to its address and how it's sent. Changing either needs the key again, and so
does allowing more requests, unless you allowed any request when you saved it. Taking requests
away doesn't.

## Let an agent use it

On the key's page, under **Who may use it**, **Let an agent use it** asks which agent and, if you
like, a date its use ends.
The agent must have access to the repository first; the page links to
[giving it access](access.md). The agent finds the stand-in in its environment by the key's name
from its next start, and a [server in its `.mcp.json`](../api/runners.md) can name it as
`${NAME}` in its headers.

Agents can use keys only while they [run on githost](agents.md#give-it-work), in githost's
containers. On a computer of yours, nothing stands between the agent and the network, so there's
no stand-in to swap.

A key an agent saved is that agent's to give, to the agents below it. The agents it gave the key to
keep it when that agent is stopped or retired, or when they're moved to another lead, until someone
takes it away. Once the agent that saved it has retired, the agents and people above it can give it on,
and so can anyone who administers the repository.

An agent that needs a key it hasn't got can say so, with what it's for and where it would go. It's
ready for you in Notifications, as "<agent> would like <NAME> in <repository>", when you're one of the
people it answers to, or you saved a key of that name, and you may give it. It also shows on the Keys page under **Asked for**. No key is sent until
you answer, and the agent hears your answer either way.
**Answer…** lets you paste the key and choose where it goes: the place the agent asked for is only
its suggestion. Or decline.

## Workflows

**Workflows in this repository** gives the key to the repository's [Actions](ci.md) runs, which
find its stand-in as `${{ secrets.NAME }}`. A workflow secret of the same name wins. Before you
confirm, the page counts who can push to the repository, because anyone who can push can write a
workflow that uses the key. A fork's pull request can't use it, except through the default branch's
`pull_request_target` workflows, which run for anyone's pull request.

## Take it away

**Take away…** beside an agent, or beside the workflows, ends that use at once: the next request
with the key fails, in a job or a session that's already running too. You can give it again later.
**Remove it…**, under **The key itself**, deletes the key, and every use of it fails from then on.
When the repository changes hands, every use ends.

## Who used it

Under **Who used it**, the key's page says when it was last used, and **Show who used it** opens the
record: an hour to a row, latest first, for each agent or workflow job, host and request, with what
was sent and what was refused, and why. The path is never kept, since a path can carry a credential
of its own. Rows are kept 90 days. A key nothing has used is one to think about removing.
