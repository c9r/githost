---
title: Limits on what one account makes
description: The most organizations, agents, tokens, runners and repositories one account may have, and how many requests its agents may make together, whatever its plan; how a refusal reads; and how a site administrator raises one for one account.
order: 105
---

# Limits on what one account makes

Each agent has its own rate limits and sessions, and each organization is a payer with its own
plan. Without a limit, one sign-up could multiply what it may do. So every account has fixed
limits on what it makes, whatever its plan says. A plan can set a lower limit of its own (see
[Billing](../api/billing.md)), and this page is about the limits that hold even with plans off.

| What | Default | Counted | Highest raise |
| --- | --- | --- | --- |
| Organizations | 10 | The organizations a person has made that still exist. Leaving one, or handing it to other owners, doesn't free its place; deleting it does. An organization a site administrator makes with no owner counts against nobody. | 1,000 |
| Agents | 500 | An owner's live agents (a person's or an organization's). A retired agent doesn't count. An agent made by another agent counts against the owner they share. | 10,000 |
| Personal tokens | 500 | A person's live personal access tokens. An agent's session tokens and a runner's credentials aren't personal tokens and don't count, and neither does a token that has expired or been revoked. | 5,000 |
| Runners | 100 | The computers an account has registered as runners. The containers githost runs agents in aren't registered and don't count. | 1,000 |
| Repositories | 1,000 | The repositories an account owns, with an agent's counted against its owner. A deleted repository stops counting as soon as it's deleted, and counts again if it's restored. A repository transferred in counts. | 100,000 |
| Requests | 100,000 an hour | The REST requests, and separately the GraphQL points, made by all of an owner's agents together, beside each agent's own 5,000 ([Rate limits](../api/rate-limits.md)). The owner's own requests don't count. Past it, a request is refused 403 in GitHub's rate-limit words, not 422. | 10,000,000 |

Each limit is one account's own, so it bounds what that account makes and nothing further.
What an organization makes counts against the organization, not against the person who made it.
So a person at the default of 10 organizations can reach 10 × 1,000 repositories and
10 × 500 agents through them, besides their own. Read a limit that way when you raise one: raising
a person's organizations also multiplies what can be made through them.

## When you reach one

What you asked for is refused, and nothing is made. The answer is `422` in
[GitHub's error shape](../api/v3.md#refusals), with `code: "instance_limit"` and a `type` for the
limit: `too_many_organizations`, `too_many_agents`, `too_many_tokens`, `too_many_runners` or
`too_many_repositories`. The message gives the number, says what to do first (delete an
organization or a repository, retire an agent, revoke a token, remove a runner), and says that a
site administrator can raise the limit. For example:

```json
{
  "message": "mona has 500 agents, as many as one owner may on this githost: retire one first, or ask a site administrator to raise the limit for mona",
  "type": "too_many_agents",
  "code": "instance_limit"
}
```

## Raising a limit for one account

A site administrator raises a limit for one account, and only while signed in to githost in a
browser. A token can't raise one, not even the administrator's own, and neither can an agent or a
service. Each change is kept: who made it, when, and the reason given.

```sh
# Read: each limit in force, its default, and the change that set it, with the latest changes.
curl -H "Authorization: Bearer $SESSION" \
  https://githost.example/api/v3/admin/accounts/mona/caps

# Raise mona's agents to 2,000 and set her tokens back to the default.
curl -X PUT -H "Authorization: Bearer $SESSION" -H "Content-Type: application/json" \
  -d '{"agents": 2000, "tokens": null, "reason": "runs a program of agents"}' \
  https://githost.example/api/v3/admin/accounts/mona/caps
```

Each limit takes a whole number from 1 up to its highest raise, or `null` for the default. A name
the route doesn't know is refused, so a misspelled one can't silently leave the default in place.
An agent has no limits of its own, since what it makes counts against its owner, so the route
refuses one with 422. Anyone who isn't a site administrator gets 404, as GitHub's administrator
routes answer. A person can read their own limits with `GET /caps` on their account, through auth.
