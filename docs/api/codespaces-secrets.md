---
title: Codespaces secrets API
description: "The secrets an agent's machine gets, at a person, an organization or a repository, and holding one back so the machine never has its value."
order: 18
---

# Codespaces secrets API

An agent's machine gets Codespaces secrets in its environment, by the same rules as a codespace on
GitHub. They're GitHub's routes and shapes, so `gh secret set --app codespaces` works unchanged. A
value comes sealed, and no route ever answers with it.

| Whose             | Routes under `/api/v3`                   | Who sets and deletes them |
| ----------------- | ---------------------------------------- | ------------------------- |
| Yours             | `/user/codespaces/secrets`               | You                       |
| An organization's | `/orgs/:org/codespaces/secrets`          | Its owners                |
| A repository's    | `/repos/:owner/:repo/codespaces/secrets` | Its administrators        |

People who can write to a repository can list its secrets: their names, dates and `held_back`. An
agent can't set or delete a secret at any level, whatever its role, since a secret reaches other
agents' machines too.

## Hold a secret back

A secret that's held back never enters the machine. The environment has a stand-in under the secret's
name, and githost puts the value in as a request leaves the machine, only toward the hosts you name.
Set it with `held_back` in the same PUT as the value:

```json
{
  "encrypted_value": "…",
  "key_id": "…",
  "held_back": {
    "hosts": ["api.example.com"],
    "headers": [{ "header": "authorization", "how": "bearer" }],
    "calls": [{ "name": "deploy", "method": "PUT", "path": "/sites/*" }]
  }
}
```

- `hosts`: exact public host names, at most 8.
- `headers`: where in the request the value goes. `how` is `bearer`, `basic` or `bare` (the header's
  whole value). Left out, it's `authorization` as a bearer token, or
  for [Claude's credentials](#claudes-credentials) the header Anthropic reads them from.
- `calls`: the only requests that may carry it. In `path`, `*` is one segment, and `**` at the end is
  any number of them. Left out, any request to those hosts may.

A request that goes anywhere else is refused with 403, and the refusal names the call. Deleting the
secret, or taking it away from an agent or a repository, stops its use within 10 seconds.

### Change where it goes

Without sending the value again, you can hold back a secret that wasn't, or name fewer hosts, headers
or calls. Anything wider takes the value in the same request: a new host, header or call, or
`"held_back": null`, which puts the value into machines. Without it the answer is 422 with
`"type": "value-needed"`.

## Claude's credentials

A new `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` starts held back to `api.anthropic.com`, for
the calls that send messages, count tokens and list models. Agents use it and never see it. To use
the key for something else there, such as message batches, send your own `held_back`. `null` puts the
value into machines. One that was set before this default stays as it was: if its `held_back` is
`null`, agents can read it until you set one.

`CLAUDE_CODE_OAUTH_TOKEN` is kept only at a person or an organization, and only a site administrator
sets it.

## Choose which of your agents

At your own account a secret also says which of your agents use it:

- `agents`: `all` or `selected`. A new secret is for none of your agents until you choose, except
  Claude's credentials, which start with all of them.
- `selected_agent_ids`: the agents it's for.
- `GET` and `PUT …/:name/agents`, and `PUT` and `DELETE …/:name/agents/:agent_id`, work as GitHub's
  `/repositories` routes do.
