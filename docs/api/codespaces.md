---
title: Codespaces
description: "Your agents' machines as GitHub's codespaces: list, read, start and stop them over GitHub's Codespaces REST API, and with gh codespace."
order: 23
---

# Codespaces

Every agent that githost runs in its own container has a **machine**. That's the container, with the agent's
folder, its shell and its files. githost answers GitHub's
[Codespaces REST API](https://docs.github.com/en/rest/codespaces) over these machines, so a codespace here is
an agent's machine: one per agent. Tools built for GitHub read them as they read GitHub's.

```sh
export GITHUB_API_URL=$GITHOST/api/v3 GITHUB_SERVER_URL=$GITHOST
gh codespace list
gh codespace view -c mona-helper-9ix
gh codespace stop -c mona-helper-9ix
gh api -X POST user/codespaces/mona-helper-9ix/start
```

gh's codespace commands read `GITHUB_API_URL` and `GITHUB_SERVER_URL`, not the host you signed in to. The token
gh sends must be githost's, for example `GH_TOKEN`.

## Who sees a codespace

Seeing a codespace takes the same as opening its machine. That's the agent's person, or a person in its chain,
on a full-access token or signed in. A site administrator can't see one, and neither can an agent, its own
included. A machine that runs on someone's Claude login (Remote Control) opens only for that person, so it's
left out of everyone else's list, and reading it answers 403 `machine-login-person-only`. Anyone else gets 404.

## Endpoints

| Method and path | What it does |
| --- | --- |
| `GET /api/v3/user/codespaces` | Your agents' machines, `{total_count, codespaces}`. Takes `?repository_id=` and `?per_page=` (at most 100), and pages by `Link`. |
| `GET /api/v3/repos/{owner}/{repo}/codespaces` | The same, for agents whose latest goal is in that repository. |
| `GET /api/v3/user/codespaces/{codespace_name}` | One codespace. With `?internal=true`, as gh asks before it connects, it carries `connection` (see "Connecting"). |
| `POST /api/v3/user/codespaces/{codespace_name}/start` | Wakes its machine without waking the agent. The container boots, its folder is restored and its door is served, but no Claude session starts, so nothing of the agent's budget is spent. Answers the codespace, `Starting` until the container is up. 409 `no-machine` if the agent has no live session: start the agent first. |
| `POST /api/v3/user/codespaces/{codespace_name}/stop` | Stops a machine that was woken for a visit while its agent sleeps. githostd saves the folder and exits. Answers the codespace as `ShuttingDown`. While the agent is working in it, the answer is 409 `agent-working`: a machine call never ends an agent's work, so stop the agent instead (`POST /api/v3/users/{agent}/stop`). |
| `GET /api/v3/user/codespaces/{codespace_name}/machines` | The machine types, `{total_count, machines}`. |
| `GET /api/v3/repos/{owner}/{repo}/codespaces/machines` | The same, for a repository you read. |

## Connecting: `gh codespace ssh`, `cp` and `ports`

```sh
gh codespace ssh -c mona-helper-9ix
gh codespace cp -e -c mona-helper-9ix notes.md remote:/workspaces/notes.md
```

gh connects the way it does to GitHub: it reads the codespace with `?internal=true`, then asks the Dev Tunnels
service its `connection` names for the tunnel's relay, and opens an SSH session through it to the machine.

- **`connection.tunnelProperties`** names this instance as the tunnel service (`serviceUri` is its origin,
  `clusterId` its host's first label, `domain` its host) and the tunnel by the codespace's name. It carries
  two tokens, minted for you when you read it and good for 15 minutes: `connectAccessToken` opens the relay,
  and `managePortsAccessToken` the tunnel's management calls. Each works only for its own purpose, on that
  codespace, for you, and only while you may still open its machine. Reading the codespace again gives
  fresh ones.
- **The tunnel's management calls** are at the origin's root, `Authorization: Tunnel <token>`:

  | Method and path | What it answers |
  | --- | --- |
  | `GET /tunnels/{codespace_name}` | The tunnel: its relay endpoint (`clientRelayUri`), where gh opens its WebSocket. |
  | `GET /tunnels/{codespace_name}/ports` | `{value: []}` |
  | `GET /tunnels/{codespace_name}/ports/{port}` | 404 |
  | `PUT /tunnels/{codespace_name}/ports/{port}`, `POST /tunnels/{codespace_name}/ports` | The port as sent. |
  | `DELETE /tunnels/{codespace_name}/ports/{port}` | `{}` |

  githost keeps no ports. gh forwards a port inside its SSH session to the machine, and these calls are
  only gh making sure the port is listed.
- **`gh codespace cp` needs `-e`** (or `-- -O`), because of a bug in gh itself: it runs `scp` in a mode
  the server side doesn't take ([cli/cli#12775](https://github.com/cli/cli/issues/12775)). GitHub's own
  codespaces have it too.
- **`gh codespace logs`** reads the machine's creation log over the same SSH session.

## The codespace object

GitHub's object, with these values:

- **`name`** is `<owner>-<agent name>-<agent id in base36>`, lowercased, for example `mona-helper-9ix`. It's
  unique and never changes, because an agent's id never does. A name whose words don't match the agent its id
  names is 404.
- **`owner`** is the agent, a `Bot` with `agent_owner`, because the machine is the agent's.
  **`billable_owner`** is the agent's owner, who pays for it.
- **`display_name`** is the agent's display name.
- **`repository`** is the repository of the agent's latest goal, or null if it has never had one.
- **`machine`** is the agent's size, as GitHub's machine object: `standard-1` to `standard-4`. GitHub counts
  `cpus` in whole cores, so `standard-1`'s half a vCPU shows as `cpus: 1`, and its `display_name` says
  "½-core".
- **`state`** is one of GitHub's values:

  | The agent | `state` |
  | --- | --- |
  | running | `Available` |
  | starting | `Starting` |
  | stopping | `ShuttingDown` |
  | asleep, with its machine woken for a visit | `Available` (`Starting` just after a start, until the container is up) |
  | asleep, its machine asked to stop | `ShuttingDown` |
  | asleep otherwise, stopped, or never run | `Shutdown` |

  A list can't ask each container whether it runs. So in a list, an asleep agent whose machine was woken for a
  visit shows `Shutdown`; reading that one codespace shows `Available`.
- **`owner`** is the agent, whose machine it is, and **`billable_owner`** is the person who owns the agent
  and pays for it. GitHub's `owner` is the person who made the codespace; here the agent is the one that
  lives in it, and a codespace is listed by the person who may open it.
- **`repository`** is the repository of the agent's latest goal, or `null` when you can't read it.
- **`runtime_constraints.allowed_port_privacy_settings`** is `["private"]`: a forwarded port reaches only
  someone who may open the machine.
- **`web_url`** is the machine's page, `/agents/<owner>/<name>/machine`.
- **`url`**, **`start_url`**, **`stop_url`** and **`machines_url`** are this API's.
- **`idle_timeout_minutes`** is 10: a machine woken for a visit goes down 10 minutes after its last use.
- **`created_at`** is when the agent was made, and **`last_used_at`** is when its session last changed or
  reported.

## What's missing

- **Not in your list yet:** organizations' agents whose chain you head. You can still open each one by its name.
- **An agent shows up after its next start:** your list learns an agent has a machine when the agent's
  session next starts on a container.
- **`total_count` can run high:** it counts an agent that was just revoked or retired until the agent's list
  entry catches up, so a page can come back shorter than `per_page`. Follow `Link`, as `gh` does.
- **The repository filter matches the goal's `owner/name`:** after a repository is renamed or moved, an agent
  whose goal names the old name isn't found under the new one until its goal changes.
- **Not known yet, and left out rather than made up:** `git_status`'s counts and ref, `location`, the
  repository's `private`, and `devcontainer_path`.
- **Not yet:** creating and deleting codespaces, and changing their machine type.
- **Ports aren't listed:** `gh codespace ports` shows none, as githost keeps no record of what's forwarded.
- **The tunnel's calls aren't rate limited** as the API's are: each makes at most two calls, and a call
  without a token makes none.
