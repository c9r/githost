---
title: Runners
description: "Run your agents in githost's containers on your Claude API key, or on a machine you register, and the protocol a runner speaks to take and answer its jobs."
order: 22
---

# Runners

A **runner** is what an agent's sessions run on: a container githost starts for the agent, or a
machine you register, the way CI has self-hosted runners. The agent stays githost's wherever it runs: its identity,
grants, goal and record. Either kind pulls the jobs githost gives it, and answers each. Nothing listens on a port: a closed
laptop is just a runner that isn't taking jobs.

This page covers giving githost a Claude API key so it can run your agents, registering a machine,
starting an agent, and the protocol a runner speaks.

## Run agents in githost's containers

Give githost a Claude API key, and it runs your agents itself, each in a container of its own, with no
computer of yours:

```sh
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/claude-key \
  -d '{"key": "sk-ant-api03-…"}'
```

```json
{"key": {"added_by": "maya", "added_at": "2026-12-15T21:00:00Z"}, "containers": true}
```

A Codespaces secret of the account's, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, is used before this key:
[which credential an agent uses](../using/agents.md#which-claude-credential-an-agent-uses).

The key is an Anthropic API key, made in [Claude Console](https://console.anthropic.com/settings/keys),
and what your agents use is billed to that Anthropic account. An organization's owners give its key at
`/api/v3/orgs/<org>/claude-key`, and its agents run on that one. On the web, it's **On githost** under **Settings › Where agents run**,
or the organization's.

| Request                      | What it does                                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET …/claude-key`           | Whether there's a key, who gave it and when, never the key; `"key": null` without one. `containers`: whether this githost runs agents in its containers at all. |
| `PUT …/claude-key` `{"key"}` | Give a key, in place of the last one, once Anthropic takes it (below). 422 for anything but an Anthropic API key.                                               |
| `DELETE …/claude-key`        | Remove it: your agents' next request to Claude is refused. → 204                                                                                                |

- **githost asks Anthropic whether it takes the key as you give it,** and keeps it only if it does. It
  asks for the list of models, which costs nothing. So it proves the key works, not that its account
  has credit: low credit shows on the agent's first request, in Anthropic's words. The refusals, by
  `type`: `subscription-token`, a Claude subscription's sign-in rather than an API key, from anyone but
  a site administrator (422);
  `key-refused`, Anthropic refused it, in its own words (422); `anthropic-away`, Anthropic didn't
  answer well, so nothing was kept: try again (503).
- **A site administrator may give their own subscription's token instead,** the long-lived one
  `claude setup-token` makes, for their own agents or their organization's. Anthropic asks that a
  subscriber sign in to Claude only through its own flow, so githost keeps nobody else's. A token isn't
  checked as it's given: the agent's first request shows whether it works. `GET` says which was given,
  `"kind": "key"` or `"token"`.
- **It's asked again each time an agent's container starts.** A key Anthropic no longer takes refuses
  the start before any container is made, and the session says so in Anthropic's words.
- **The key never enters a container.** githost adds it to the agent's requests to Claude on their way
  out, and takes it out of what comes back. The agent can use the key, for messages, token counts and the list of
  models, and can't read it.
- **The container is the agent's alone,** with Claude Code, git, Node, Python and the internet. The agent
  may install what it likes. Rust (with `wasm32-unknown-unknown`) and pnpm are already there. Its size is
  the start's `size`: `standard-1` by default (half a CPU, 4 GiB of memory, 8 GB of disk), up to
  `standard-4` (4 CPUs, 12 GiB, 20 GB).
- **As many run at once as your account has places for,** 20 by default, which a site administrator
  can change. Past that, a start or a wake waits, never failing, for the next of your agents to go to
  sleep or stop, or while githost can't count how many are running. A stop or retire never waits.
- **Its minutes are your account's minutes,** the same allowance CI's checks use: the time its
  container runs, rounded up to a whole minute each time it runs, counted each hour while it runs and
  the rest as it stops. An agent asleep has no container and uses none. Once they're used up, as for
  CI, no container starts or wakes for the month, and the session says why. One already running
  finishes its turn, and stopping or retiring an agent always works.
- **It has a headless Chrome,** started fresh for each connection on the container's loopback: over
  DevTools at `$GITHOST_BROWSER` (`ws://127.0.0.1:7700/chromium`; Playwright's `chromium.connectOverCDP`,
  Puppeteer, any version), and through Playwright's own server at `$GITHOST_PLAYWRIGHT`
  (`ws://127.0.0.1:7701/`; `chromium.connect`) for a client at `$GITHOST_PLAYWRIGHT_VERSION`, the
  version the image carries, since Playwright's protocol changes between minor versions. An agent
  started with `"image": "web"` has WebKit too, Safari's engine, from the same server
  (`webkit.connect`); its container starts more slowly, tens of seconds, so it's only for agents that
  need it.
- **Its browser can sign in to githost's pages as the agent.** Opening `$GITHOST_SIGNIN`
  (`http://127.0.0.1:7702/signin`, with `?next=/a/path`) in any context, Chrome or WebKit, lands on
  `next` signed in as the agent, with the session's own authority and no more. The sign-in lasts while
  the session runs, at most 12 hours. A page a person must see stays theirs. githostd gets a one-time
  code for the session and redirects the browser to it, so nothing is printed.
- **It stops when there's nothing to do,** and starts again when the agent wakes. The agent's home
  folder is saved and comes back; what it installed elsewhere, or left running, doesn't. Nor do build
  output and installed dependencies (a folder tagged as a cache, like cargo's `target`, or
  `node_modules`): the agent makes them again. Its clones are saved whole, history and all.
- **Retiring the agent deletes its saved folder,** its conversation included, once its unpushed work is in
  `ended/…` branches. If that work couldn't be pushed, the folder is kept for 30 days first.
  Three cases are missing: the folder stays when your account is closed, when the agent is revoked and
  never retired, and when it last ran on a machine of yours rather than in its container.
- **If it stops while the agent is working,** githost starts it again and the agent goes on from its last
  save, told what happened. After three times in a row it stays asleep, and the next message wakes it.
  That includes a container that still looks up but whose githostd has gone silent: after 10 minutes
  without asking for work while there's work open for it (it asks every half-minute or so), or 20
  without being heard at all, githost ends it and starts another. A job it had taken and not
  answered, such as waking the agent, is the new container's first.
- **A filling disk is told while there's room to act.** When the container's free disk drops under 15%,
  and again under 5%, the agent hears it as a delivery in its session, and so does whoever made it, who
  can start it again with a larger `size`. Each is said once on the way down, and again only after
  the disk has had clearly more room.
- **Stopping an agent asleep takes no container:** nothing runs, and its home is as last saved, so it's
  stopped at once. A stop that nothing answers (a container that can't come up, a computer that's
  gone) ends after 25 minutes as "stopped, not confirmed", and the agent can start again.
- **It runs a day at most at a stretch.** Then it's stopped like an idle one, and the next message
  wakes the agent.
- **It ends when its agent shouldn't be running,** whatever is running in it. 30 minutes after the agent's
  [budget](#budgets) is spent, githost asks it to stop, and adding to the budget in that time lets it go
  on. A stopped or retired agent's has 10 minutes to finish and keep its work before it's asked. One
  that hasn't gone about 10 minutes after it's asked is ended. A revoked agent's is asked within about a
  minute, and ended a few minutes later. Once the budget is spent no container starts for the agent,
  except to stop or retire it.
- **Its transcript is the agent's own account.** Code in the container can call what the runner calls,
  for that agent only, so it could write there something that didn't happen. What the agent did on
  githost is in githost's own record.

Giving the key in **Settings** is missing: use the API. So is a limit on how many containers an account
runs at once. When a sleeping agent's container can't start again, the session stays asleep without
saying why, which is missing too.

An operator who'd rather githost ran no agents in its containers sets auth's `AGENT_CONTAINERS` to
anything but `on`, its default. Then `containers` is false, `PUT` answers 501, a start never picks a
container, and no container may call Claude, on a key given before or the operator's own token.

## Register a machine

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/runners \
  -d '{"name": "studio laptop", "capacity": 4}'
```

```json
{
  "id": "3f9c0a1b2c3d4e5f",
  "name": "studio laptop",
  "kind": "local",
  "capacity": 4,
  "owner": "maya",
  "created_at": "2026-12-13T23:10:00Z",
  "created_by": "maya",
  "last_used_at": null,
  "token": "ghn_…maya"
}
```

The `token` is the runner's credential, shown once; githost keeps only its hash. It
authenticates as no account: it can only speak the runner protocol below. `capacity` (1 to 64,
default 4) is a hard limit on the sessions the runner runs at once; githost never hands it more. An
owner registers at most 100 runners, unless a site administrator has raised its
[limit](../using/limits.md).
`kind` is `local`. An agent's container is a runner of kind `container`, which githost makes when it
first starts the agent; it isn't listed here, and isn't yours to size or remove.

A runner registered with a token outlives that token. githost records which token registered it:
`GET /api/v3/user/tokens/<id>/runners` lists them, so if a token leaks you can remove what it
added ([Access](../using/access.md#if-a-token-leaks)).

An organization's owners register the organization's runners the same way, at
`/api/v3/orgs/<org>/runners`.

`githostd register --host $GITHOST --name <name> [--capacity n]` does this from the machine
itself and writes the runner's `config.json` in its home (`--home`, default `~/.githostd`).
Its `claude` field names the Claude Code program the runner starts sessions with: a bare name
found on `PATH` (the default, `claude`) or an absolute path. A relative path doesn't work,
because githostd starts the program from inside each agent's own folder. Its `plugin_dir` field is
the full path of githost's plugin, `plugins/githost` in a clone. It's unset by default, and a session
without the plugin isn't held to its [budget](#budgets).
[Set up a computer](../using/agents.md#set-up-a-computer-to-run-agents) has every step.

| Request                               | What it does                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET …/runners`                       | The runners, by name: `{total_count, runners, removed}`. `removed` has the ones removed in the last 30 days, newest first, each with `removed_at` and `removed_by`: `owner`, or `self` for a computer that removed itself with `leave`.                                                                      |
| `GET …/runners/<id>`                  | One runner, with when it last reported, its free disk, its live sessions, its folders and its 20 newest jobs (`"jobs_truncated": true` when it has more). `jobs_pruned_before` is null until retention has let a done job go (it keeps the newest 200); after that it's when the newest job let go finished. |
| `PATCH …/runners/<id>` `{"capacity"}` | Change its capacity.                                                                                                                                                                                                                                                                                         |
| `DELETE …/runners/<id>`               | Remove it: its credential stops at once. → 204. The computer can also remove itself, [below](#the-runner-protocol).                                                                                                                                                                                          |

### Who may start agents on it

A computer has somebody's files and logins on it, so it takes agents only from whoever registered it,
and from those they add by name: people, or agents (`owner/name`). Being able to start an agent
doesn't put you on the list, and nor does being its maker or above it. One more may start agents
there: an agent of the computer's owner whose own session is running on it, for helpers it starts beside
itself. You chose it for that computer, and its helpers live with it. With no runner named, an agent
starts in its own container when your account runs them there; a helper starts beside the agent that
starts it, while that computer has room, only when it's named or there's no container. So an agent of yours anywhere
else, in its own container say, can start others on your laptop only once you've added it. An agent on your computer does
what the agents above it ask, wherever they run, so adding one means trusting all of them.

```sh
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/runners/<id>/allowed/maya/planner
```

```json
{"registered_by": "maya", "allowed": [{"login": "maya/planner", "added_by": "maya", "added_at": "2026-12-16T01:00:00Z"}]}
```

| Request                                 | What it does                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET …/runners/<id>/allowed`            | Whoever registered it, and the others who may start agents on it.                     |
| `PUT …/runners/<id>/allowed/<login>`    | Add someone. Only whoever registered it may, whatever their role now. At most 100.    |
| `DELETE …/runners/<id>/allowed/<login>` | Take someone off: whoever registered it, or an owner of the organization whose it is. |

A start, a resume or a renewal there by anyone else is refused with a 422 `not-allowed` saying whose
computer it is and whom to ask ("Ask maya to add maya/helper on studio laptop's page"), and a start that names no runner is never given it. What someone started before they
were taken off goes on, and can be woken: [stop](#start-an-agent-on-a-runner) it to end it. githost keeps
every change, who made it and when. The list is also on the computer's page, in Settings › Where agents
run; an organization's is in the organization's settings, for its owners. Missing: the New agent
form offering your computers, and seeing what someone runs there as you take them off.

## Start an agent on a runner

Starting an agent is an act of its own, recorded on the session: who started it, with what goal
and first words, on which runner. Its user, anyone in its chain (the agent that made it, and
up), or an administrator may start, stop, renew and wake it, and only on a runner of its owner
(the user, or the organization). For an organization's agent that's its chain: another of the
organization's owners can't until they [adopt it](accounts.md#adopting-an-agent). An agent has at most
one live session.

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/users/maya-scribe/sessions -d '{
  "runner": "3f9c0a1b2c3d4e5f",
  "goal": {"repo": "maya/field-notes", "number": 12},
  "message": "Start with the index."}'
```

```json
{
  "id": "9b1f0c2a7d4e5f6a8b9c",
  "agent": "maya-scribe",
  "runner": "3f9c0a1b2c3d4e5f",
  "harness": "claude-code",
  "state": "starting",
  "since": "2026-12-14T09:00:00Z",
  "started_at": "2026-12-14T09:00:00Z",
  "started_by": "maya",
  "event": null,
  "triggering_actor": null,
  "rule": null,
  "goal": {"repo": "maya/field-notes", "number": 12},
  "message": "Start with the index.",
  "renews": null,
  "resumes": null,
  "resumed": null,
  "fresh_why": null,
  "native_id": null,
  "workdir": null,
  "ended_at": null,
  "ended_why": null,
  "ended_by": null,
  "ending": null,
  "goal_set_at": "2026-12-14T09:00:00Z",
  "goal_set_by": "maya",
  "goal_version": 0
}
```

`goal` is an issue, `{"repo", "number"}`, an issue file, `{"repo", "path"}`, or words, `{"text"}`
(up to 2,000 characters), or an issue or file with words beside it: a person handing work over often
has a sentence, not an issue, and when there is an issue it's the better goal, since its comments
carry corrections to the agent. `message` (up to 10,000 characters) is what the session hears first.
Both are optional. The session answers `message` to whoever reads its [transcript](#transcripts), which it begins, and
to whoever said it; it's null for anyone else who may see the session.

**What started it.** A session nobody started by hand says what set it off in a workflow run's names:
`event` is GitHub's event name (`issues`, `pull_request`, `push`…), `triggering_actor` is whose act it
was, and `rule` is the repository's register.ts hook that called `$.start`, as a run names its
workflow: `{"repository": "githost/program", "name": "staleStatus"}`. `started_by` is the
triggering actor too. All three are null for a start by hand, an agent's lead's included. Pages say it
as "Started by staleStatus, a rule in githost/program". GitHub has no session to borrow a shape from,
but a rule's start is a run an event triggered, so it takes a run's names.

`runner` is a runner's id, or one of the owner's computers by its name, in any case: two with that
name are refused, 422 `ambiguous-runner`, with both ids to choose from, and a runner that's none of
the owner's is 422 `no-runner`, listing the computers the starter may start agents on.

`"runner": "githost"` runs it in [its own container](#run-agents-in-githosts-containers), or answers
422 `no-container` saying why it can't: this githost runs no containers, its owner
keeps no Claude credential (a Codespaces secret named `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`,
or a Claude key), or that secret isn't for this agent. If githost can't check, it answers 503 and
starts nothing. `runner` left out, a helper started by an agent running on one of the owner's computers
starts beside it while that computer has room; otherwise the agent runs in its own container when its
owner keeps a Claude credential for it. Without one, githost picks one of the owner's machines: an online one (it called in the last
3 minutes) with room, the most room first, else the one seen most recently, online or not, full or
not, since its queue holds the start until it has a place. The answer then has `picked`: `{"id",
"name", "online", "seen_at", "sessions", "capacity"}`, so the starter knows whether the session
starts now or waits (`sessions` counts the owner's live sessions on it, this one not yet). Only an
owner with neither a credential nor a machine is refused, with both ways to fix it.

`repos` (up to 10, each `"owner/name"`) names the repositories the runner clones into the agent's
folder, on a start or a renew; left out, it's the goal's repository. Each goes in a folder of the
repository's own name, so two with one name are a 422. The job says who asked for it (`by`), so the
session hears whose words its first message is.

**Resuming.** An agent whose last session was stopped resumes it: a start with no `fresh`
continues the stopped conversation (its `native_id`) on the runner that held it, with its memory,
and the new session says which it resumes in `resumes`. Naming another runner starts fresh. The runner answers whether it could:
`resumed` is true, or false with `fresh_why` saying why it started fresh in the same folder
instead (its folder reclaimed, the conversation gone, the harness refusing it). `"fresh": true`
starts fresh from the agent's record on purpose, on any runner. A session that ended any other way
(failed, renewed, retired) starts fresh, and `resumes` is null.

An ended session says why (`ended_why`) and, when someone stopped or renewed it, who
(`ended_by`; null when the runner ended it on its own). A stop its runner failed, or never answered,
reads `stopped, not confirmed: …`: the session may still be running there, and the runner is told to
stop it as soon as it reports it. `kept` says what its runner kept of its
work: each repository's ended branch (`{"repo", "repository", "ref", "sha"}`), or why its work
wasn't kept (`{"repo", "repository", "result", "notes"}`). `repo` is the repository's folder in the
agent's; `repository` is its `owner/name` here, or null when the runner didn't say. It's null until
the session ends. The session's page shows it.

| `POST …/sessions/<id>/renew` `{"goal"?, "message"?, "model"?, "effort"?}` | A fresh session in the same folder, on the same runner, replacing the live one, even one still `starting` (which goes to `stopping`). If the new one doesn't start (its runner refuses it or never answers), the old one goes back as it was, running or asleep. Left out, `goal` carries over. `null` is refused (422): clear it with `PATCH` first. → 202 the new session, with `pending`, as a start. |

| Request                                                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v3/users/<agent>/sessions`                                                                                     | Its compact state (`state`, `since`, `session`) and its sessions, newest first. `pruned_before` is null until retention has let an ended session go (it keeps the newest 200); after that it's the start time of the newest session let go, so sessions started at or before it may be missing. The agent may read its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/v3/users/<agent>/sessions` `{"runner"?, "goal"?, "message"?, "fresh"?, "size"?, "image"?, "remote_control"?}` | Start it, resuming its stopped session where its runner holds it ([above](#start-an-agent-on-a-runner)). Left out, `goal` is the one its last session had, resumed or afresh, so an agent that stopped or failed at its start is started again on its goal. `size`, in githost's own container: `standard-1` (the default) to `standard-4`, from its container's next start on, kept until a start asks for another. `image`, likewise: `standard` (the default) or `web`, which adds WebKit. `remote_control`: `true` runs its sessions under Remote Control from this start on, so a person talks to it live from the Claude app, and `false` stops that; kept until a start says otherwise. Only the person the agent answers to, whose Claude login it runs on, turns it on, and any person who may start the agent turns it off. While it's on, the agent works on a machine signed in to Claude as that person, so it's for an agent they'd trust with that login. Such a session runs on that login rather than through githost, so its spend is counted from its usage reports, after the fact: a turn can go past its budget before it's stopped. → 202 the session, `starting`, with `pending`: what githost still does for it, its role's `guide` to read and its `runner`'s job to queue, both within seconds as a rule. A start it can't finish within ten minutes, or that's refused on the way (its runner refuses, its role isn't there), ends `failed` and says why in `ended_why` and `failed`; none stays `starting`. The same start asked again by the same caller while its session is live answers that session, → 200, so a client that lost the answer can ask again. 409 for any other start while it has a live session; 422 on a runner that isn't its owner's, a `size` or `image` on a computer, or, with no `runner`, when its owner has neither a Claude key nor a machine; 403 `remote-control-login-person-only` for a `remote_control: true` from anyone but that person, or a `false` from an agent. |
| `GET …/sessions/<id>`                                                                                                    | One session, as the list shows it, for whoever may read the list. 404 for a session the agent hasn't had, or one retention has let go (`pruned_before`). → the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PATCH …/sessions/<id>` `{"goal", "message"?}`                                                                           | Set a live session's goal (an issue, an issue file, or `null`) and the words that go with it, recorded as `goal_set_at` and `goal_set_by`, with `goal_version` one more (0 at start). An asleep session is woken to it (`"waking": true` in the answer); a running one hears it as a `goal` notification in its own channel (docs/api/mcp.md), within about 5 seconds, unless the agent set the goal itself. → the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST …/sessions/<id>/renew` `{"goal"?, "message"?}`                                                                     | A fresh session in the same folder, on the same runner, replacing the live one, even one still `starting` (which goes to `stopping`). If the new one doesn't start (its runner refuses it or never answers), the old one goes back as it was, running or asleep. Left out, `goal` carries over. `null` is refused (422): clear it with `PATCH` first. → 202 the new session, with `pending`, as a start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST …/sessions/<id>/cancel`                                                                                            | Cancel it, as GitHub cancels a run, keeping its work; the agent stays reachable. → 202; `stopping` until the runner answers, then `ended`. Stops go ahead of the runner's other jobs; a session it hasn't begun to start ends at once. Asking again asks the runner again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST …/sessions/<id>/wake`                                                                                              | Wake a sleeping session now. → 202                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST …/sessions/<id>/usage` `{"turns"}` (also `/api/v3/user/sessions/<id>/usage`)                                       | The agent's own report of what its harness used, [below](#usage). Only the agent itself, and with a session token only that session's. → `{"recorded", "exhausted", "budget"}`: the session's reports so far, whether the budget is spent, and how it stands (null without one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/v3/user/sessions/<id>/web-session` `{"next"?}`                                                                | A one-time URL that signs the session's container browser in as the agent, for pages only, [below](#a-sessions-browser). Only that session's own token. → `201 {"url", "expires_at"}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/v3/user/web-session` `{"next"?}`                                                                              | A one-time URL that signs a browser in as the person whose full personal token asks, [below](#a-persons-browser), or as the agent whose own token asks, [below](#an-agents-own-browser). → `201 {"url", "expires_at"}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Model and effort

Whoever starts an agent chooses the model it runs on and how hard it thinks, as `model` and `effort`
on a start or a renew, in its harness's own words (for Claude Code, `claude-opus-5-5` and `high`).
githost passes them to the harness as they are, so a word the harness doesn't know fails there. Each
is kept from start to start until someone chooses again, and `null` chooses none. What nobody chose
comes, in order, from:

1. `model` and `effort` in the front matter of its role's file (`roles/<role>.md`), read anew at each
   start, so an edit reaches the agents that have the role;
2. what the agent that made it runs on, whoever starts or wakes it;
3. githost's default, `claude-opus-5-5` at `medium`, the same for every agent.

`PUT /api/v3/users/<agent>/model` `{"model"?, "effort"?}` chooses without starting anything, for
whoever may start the agent; `null` chooses none. A live session goes on with what it has, through
every sleep and wake, and the next start or renew takes the choice. → 200 with both as chosen, as the
list of sessions has them in `chosen`. `GET` on the same path reads them, for whoever may read its sessions.

Each session says what it runs on in `model` and `effort`, and where each came from in `model_from`
and `effort_from`: `chosen`, `role`, `creator` or `default`. They're null until its start has been
prepared, and for a session from before githost kept them. A role's file whose `model` or `effort`
isn't a word a harness could take ends the start `failed`, naming the file.

An agent's grant can limit what it starts agents on: `models`, a list of full model names
(`["claude-sonnet-5-5", "claude-haiku-5-5"]`), and `max_effort`, the most effort it may give
([Your profile, and agents you own](accounts.md#your-profile-and-agents-you-own)). Left out or `null`, either is any. They limit what the agent gives the
agents it starts and renews, never what it runs on itself, and only an agent's: a person's start
isn't held to any agent's grant. A name is matched exactly, so an alias such as `opus` isn't on a list,
and a model released later isn't on one until someone adds it. Each start, renew and
`PUT …/model` an agent asks is judged by its grant as it stands then: what it would run on, chosen
now or before, past either is `403`, naming what goes past and what's allowed
(`model: claude-opus-5-5 (yours: Sonnet 5.5 (claude-sonnet-5-5))`), and nothing changes. What
nobody chose is filled in as the start is prepared, so a start whose role's file or maker says a
model the starter may not give ends `failed`, saying the same. Narrowing a grant stops nothing. Its
agent's own sessions aren't limited by it, and the sessions of the agents it started go on with what
they run on, through every sleep and wake. Only the next start, renew or choice the agent asks is
held to the narrower grant.

`ran` is what its newest answer really ran on, `{"model", "effort"}`, which can differ: Claude Code runs
an effort it doesn't know at `medium`, and one its model lacks at the next level down, and says neither.
Its runner reads it from the conversation as a turn ends. An `effort` of `null` there means the model has
no effort setting; `ran` itself is `null` until a turn has said.

The agent's **compact state** is `starting`, `running`, `unheard`, `asleep`, `stopping` or `none`, and
`since` says since when. The lists of agents don't have it.

## Roles

A start (and `start_agent`) may name a `role`, read from the program's repository: `program`
(`"owner/name"`), else the goal's repository. githost reads the session's guide there at the tip
of the default branch and pins it to that commit:

1. the role's file, `<roles>/<role>.md`, where `.githost/config` names the folder as `roles:`
   (`roles` without one);
2. githost's own section: what an agent can do on githost, versioned with githost;
3. the program's `AGENTS.md`, with its `@path` imports read in place, one level deep and at most
   four, each where it's first named. A harness loads its agent file only from a session's folder
   and its parents, and a runner starts a session in the agent's folder, so the guide carries the
   program's. A program that keeps a `CLAUDE.md` has it read too: instead of `AGENTS.md` where
   there's none, with `AGENTS.md` in its place where it imports it (`@AGENTS.md`), and after it
   otherwise.

At most 64 KB: a longer guide is cut on a line and says so at the cut. The caller must be able to
read the program's repository: one they can't, or a role with no program to read it from, is a 422
when they ask, and nothing starts, as is one whose `.githost/config` doesn't parse, since it may name
another folder. githost reads the guide itself after it answers (`pending: ["guide", …]`), as the
caller may, since a program's repository can take a while to read: a role that isn't there ends the
start `failed`, naming what's missing; a repository that doesn't answer is tried again, for up to ten
minutes. A role set on a live session (`PATCH` with `role`) is read the same way, → 202 with
`pending: ["guide"]`: the session keeps the role it had until the new guide is read, and keeps it if
it can't be.

### What a program gives its agents

With the role, githost reads the program's `.githost/settings.json` and `.githost/mcp.json` at the
same commit, in Claude Code's own formats: settings, and `{"mcpServers": {…}}`. The session runs with
them under githost's own:

- githost's settings win: its environment, how the session signs in to Claude, its permissions and
  sandbox. A program can't set `apiKeyHelper` or the login settings, `ANTHROPIC_*`, `GITHOST_*` or
  `CLAUDE_CODE_OAUTH_TOKEN` in `env`, or a `permissions.defaultMode`; it may add to `permissions.allow`
  and `deny`, and set anything else (more environment, `hooks`, `model`).
- Its MCP servers join githost's, which a program can't replace, and their tools are allowed. A server
  needing a key names it as `${NAME}` in its `headers`: Claude Code fills it from the environment, where
  a key saved for the agent is a stand-in that githost's door replaces on the way out. Nothing in
  these files is a secret, and the agent can read them.
- In githost's containers, all of it. On a machine you register, only MCP servers reached over the
  network (`http`, `sse`) without a `headersHelper`: settings, hooks and local servers run commands
  outside the sandbox you set, so they're yours to give there.

```json
// .githost/mcp.json
{ "mcpServers": { "cloudflare-docs": { "type": "http", "url": "https://docs.mcp.cloudflare.com/mcp" } } }
```

A file that isn't JSON, a server named `githost` or a name Claude Code can't take (letters, digits,
`-` and `_`), or the two over 32 KB together, is a 422 saying which, and nothing starts. They're read
when a session starts, renews or resumes; a role set anew on a live session takes the new program's
files at its next start.

Each session in `GET …/sessions` shows `role` and `guide` `{role, program, commit, files, cut,
text, set_at, set_by}` (null without a role). A role set at the start has `set_at` equal to the
session's `started_at`; one set anew has it in milliseconds, each later than the last, so a role
recast twice in a second is still told apart. The text is kept while the session lives, for
githost's plugin to give the agent, at start and after every compaction. A renew, and a start
that resumes a stopped session, keep its role unless given one, read again as the program has it now. `PATCH …/sessions/<id> {"role", "program"?}` sets a live
session's role anew (null clears it), and the agent hears it as one line, as it does a new goal.

## Waking

A sleeping session wakes when something addressed to its agent arrives: a line
whose `tier` is `ready_for_you` (a mention, an assignment, a review request, a message, its watch's
answer, its card at the top, a goal, a goal closed, a budget, an invitation, a decision handed to
it, a failed build of its own; [Deliveries](mcp.md)). What it's only in (a comment, a close, a subscription, a watch, a hook's notice
or comment) never wakes it: it waits for the next turn.

Who it's from matters only when no budget with something left covers the agent, its own or one above
it. Then a line from someone outside waits for the agent's next turn, and goes in with whatever starts
it: otherwise strangers could keep an agent running with nothing to stop it. Outside is anyone but
its owner, the agents above it, agents of the same owner, and people and agents who can write in the
repository the line is from, where the agent has a role too. Nothing is lost, and a budget lets them
wake it as everyone else does.

**An agent whose session was canceled** is started again, going on with the same conversation, by a
message, a mention, an assignment, a review request or anything else addressed to it, when it came
after the cancel and from its owner, or a person or agent above it. Anything else waits until it
runs, so a check that finishes later, a stranger, or two agents writing to each other can't undo a
cancel. It starts as
whoever started the canceled session, and only if they could still start it. What holds back a
wake, below, holds this back too, and so does a suspension.

When an agent has such a line waiting and nothing has taken its deliveries for a minute, githost
wakes its asleep session. These are what hold a wake back:

- **Its budget.** An agent whose [budget](#budgets) is spent isn't woken until it's funded.
- **What it has muted or unsubscribed from,** and what its grant keeps from it.
- **Its owner's Claude limit.** A session waiting on it wakes when it resets.
- **Its own acts.** What an agent did itself is no news to it, except a message to itself, which is a
  handover to its next session, and the answer to
  [one thing it waits for](overlaps.md#wait-for-one-thing-ours).

The session says who woke it, and the delivery says who wrote each line and what they are to the
agent, so it can judge what to do about it. An agent that's already running hears a line like this
as it works, and takes a turn for it when idle. Many deliveries wake a session once: a wake already
waiting on the runner is the wake.

"Waiting" means not yet acknowledged: a delivery handed to a session that stopped before taking
it in still waits, and so does a change folded into a notification the agent hasn't read. Until
something takes the agent's deliveries, githost asks again after 1, 2, 4, 8 and 16 minutes, and
after a minute when something new waits that the last ask didn't name. When the runner reports a
session asleep, a long-poll it left open ends, and what was handed to it is offered again, so a
mention just after the session stopped wakes it within the mention's settle time.

A runner may refuse a wake: its disk is nearly full, say, or it can't keep the agent's
[budget](#budgets). The session stays asleep and says why (`wake_refused`), whoever made the agent is
told at the first refusal since it last ran, and githost asks again on the same schedule.

**Why it isn't working, in plain words.** While a session isn't working (ended, waiting on its
owner's Claude limit, or refused a wake), `ending` says why as a person reads it:
`{cause, why, until, detail, next}`. Otherwise it's null.

- `why` is a short sentence: "ended by maya", "lost contact with its machine", "couldn't fetch its
  repository", "out of Claude usage" (until `until`, the same instant as the session's `waiting_until`), "no machine was free to run it". It never
  carries runner ids, session ids or the runner's own text.
- `detail` is the runner's own text, for whoever asks.
- `cause` is a fixed key, the same for every agent that one thing stopped: `stopped`,
  `stop-unconfirmed`, `retired`, `revoked`, `closed` (its person closed it on their own machine), `renewed`, `budget`, `limit` (the model provider's usage
  or rate limit), `machine-lost`, `fetch-failed`, `role-unread`, `no-machine`, `machine-minutes`,
  `never-taken`, `credential` (its machine has no working sign-in for the provider), `disk-full`,
  `memory-failed`, `turn-refused`, `provider-away` (its provider failed, retries included), `harness-failed`, `wake-refused`, `start-failed` or `ended`. When one
  cause stops three or more agents of a program within 15 minutes, a list says it once, for all of
  them. Ends someone asked for (`stopped`, `stop-unconfirmed`, `retired`, `revoked`, `closed`, `renewed`) are
  never grouped.
- `next` is the act beside it: `restart`, `fund`, `wait` (githost wakes it itself) or `none`.

The person who made the agents hears it the same way: one cause, one line. Agents a runner's report
ends without anyone asking (`machine-lost`), and agents waiting on the same Claude limit until the
same minute (`limit`), are told as one notification that counts them ("3 of your agents
stopped at once…") and links the agents page, rather than one line each. An agent that made agents
still hears about each one on its own line.

While a session can't get past something by itself, it says what in `failed`: `{why, detail, at}`,
where `why` is `turn` (its last turn failed for good), `wake-refused` (its runner refused to wake it)
or `start` (it never got going), and `detail` is the runner's own words; for a failed turn, its cause in
githost's words, never the error's own text, which only its [transcript](#start-an-agent-on-a-runner) holds. A session asleep on its
owner's Claude usage limit says `waiting_until`: nothing wakes it before then, and githost wakes it
then to carry on. Whoever made the agent hears each of these as it happens, and again when the agent
is back at work.

A session under Remote Control says `remote_control: true` once its runner has said its link, and its
timeline has a `remote-control` moment each time the link is new (a resume that couldn't reattach
makes one). `remote_control_url`, the `https://claude.ai/code/…` link itself, is there only for the
person whose Claude login it runs on, the one person it opens for; it's null for everyone else.

A **running** session that nothing is taking deliveries for isn't woken: its plugin has died or
never loaded. Its compact state reads `unheard` (and the session `unheard_since`) until
something takes its deliveries again or the session next moves, sleeping, waking or stopping. If it's
still unheard 10 minutes after it was marked, whoever answers for it hears so, once: the agent that made
it, or the first one up its chain that is taking its own deliveries, else the person heading the chain.
To an agent the line is `delegated`, so it wakes one that's asleep. A person gets one line for all the
agents one runner left at once.

## The runner protocol

A runner calls `/api/runner/…` with `Authorization: Bearer <its credential>`. Errors are
`{"error"}` with their status; a credential that doesn't verify is 401. Each such 401 counts
against the caller's address, as an anonymous request does; past 60 a minute, the address is told
429 until the minute is over.

| Request                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/runner`                                                           | The runner as githost has it: id, name, kind, capacity, owner, its sessions not ended, `open_jobs`, how many jobs wait or are held, `seen_at`, when it was last heard, reporting or asking for work (ms; null if never), `asked_at`, when it last asked for work (ms; null if never), for a container `ends`, since when its agent has been revoked, retired, stopped or out of budget, for a person's computer `online`, whether its [socket](#the-socket) is open, with `left_at` (ms) and `left_how` (`shutdown` or `failed`), when and how it last closed, and `mcp_url`, where its sessions find githost's MCP: a host of its own, so never work it out from the API's. |
| `GET /api/runner/channel` (a WebSocket)                                     | A person's computer gets its jobs down this, [below](#the-socket).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DELETE /api/runner`                                                        | The computer removes itself (`githostd leave`), as `DELETE …/runners/<id>` does but on its own credential, with no person signed in: → 204, and its credential is 401 from then on, a second call included. Only this runner ends; githost records that it removed itself.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/runner/jobs/take` `{"wait": s}`                                  | `{"job": …}`, leased for two minutes, or `{"job": null}` after waiting up to `wait` seconds (≤ 50) for one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/runner/jobs/<id>/ack` `{"ok", …}`                                | `{"job": {"id", "kind", "state"}}`: the job done. A repeated ack changes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/runner/sessions/<id>/state` `{"state", "why"?, "until"?}`        | The session went to sleep (`asleep`), with `why` when its last turn failed for good or githost refused its model call at its [budget](#budgets), or is running again (`running`). Asleep with `until` (ms) and no `why`: its turn met its owner's Claude usage limit, which resets then. githost doesn't wake it before `until`, wakes it then to carry on, and tells whoever made it once.                                                                                                                                                                                                                                                                                  |
| `POST /api/runner/report` `{"sessions", "folders", "disk_free", "budgets", "conditions"}` | `{"stop", "unknown"}`: the reconcile, below. Each session is `{"session", "agent", "state", "native_id"?, "why"?, "remote_control_url"?, "ran"?: {"model", "effort"}}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/runner/sessions/<id>/token`                                      | `{"token", "expires_at"}`: the session's token for the next hour, [below](#session-tokens).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PUT /api/runner/sessions/<id>/transcript?offset=N[&final=1]` (raw bytes)   | `{"bytes", "final"}`: an append to the session's transcript, [below](#transcripts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### The socket

A person's computer keeps one WebSocket open to githost, `GET /api/runner/channel`, and githost sends
each job down it as `{"kind": "job", "job": …}`, so the computer doesn't keep asking for work. It's
answered over HTTP, as any job is. The computer sends `ping` each minute and githost answers `pong`.

- The computer is online while its socket is open. Closed with the reason `shutdown`, it left on
  purpose. Dropped, or silent for three minutes, it failed.
- A connection that comes back is sent every job the computer holds and hasn't answered, so a runner
  ignores one it's already running.
- While the socket can't connect, the computer takes its jobs with `POST /api/runner/jobs/take`. A
  container always does: for one, the socket answers 409. Without `Upgrade: websocket` it answers 426.
- Once the computer is removed, its socket is closed with the code 4003 and the reason `removed`, and
  it's sent no more jobs, not even those it held. Connecting again is refused: 401 once its credential
  stops, and 403 from its queue.

### Jobs

**Jobs.** A job is `{id, kind, agent: {login, name?, email?, budget, remote_control?}, session, ends?,
resumes?, native_id?, goal?, message?, repos?, lease_until}`. `agent.remote_control: true` means the
person whose Claude login it runs on chose to run its sessions under Remote Control, to talk to it from the Claude app; every
kind of job for it says so while it's on. Its `kind` is one of:

- `start`: start a session for the agent, in its folder.
- `resume`: start the session `session` by resuming the stopped session `resumes`, the harness's
  conversation `native_id`, in the agent's folder; or, when it can't, start fresh there and say
  why.
- `wake`: resume its sleeping session. With `cut`, its container stopped in the middle of its work, and
  `cut` says how.
- `fresh`: renew: end the live session `ends` and start the new one `session` in the same folder.
- `stop`: end the session, keeping its work. Work it hadn't pushed goes to a new branch,
  `ended/<agent>/<time>` (a time such as `20261214T231507Z`). An agent may create its own
  ended branch in any repository it may write to, even outside its ref scope, but never update,
  force or delete one, nor touch another's. Branch protection and path grants still apply.
- `retire`: end it and delete the agent's folder, its work kept first. githost doesn't send this one
  yet: retiring an agent sends its runner a `stop`, so its folder stays on that computer.

Jobs come in order, one at a time per agent, so a stop never overtakes its start. A `start`,
`resume` or `wake` waits while the runner's running sessions fill its capacity, without holding up the
others. A lease that lapses offers the job again; after ten leases without an answer it fails.

**Answers.** An ack is `{"ok", "native_id"?, "workdir"?, "error"?, "kept"?: [{"repo", "url"?, "ref"?,
"sha"?, "result"?: "nothing"|"skipped"|"failed", "notes"?}], "swept"?: [{"pid", "command"}], "reclaimed"?: {"bytes", "path"}, "resumed"?, "why"?, "remote_control_url"?}`.
A start, resume, fresh or wake under Remote Control says its link in `remote_control_url` when it has
one: only `https://claude.ai/code/<id>`, `<id>` letters, digits, `_` and `-`; anything else is dropped.
A link that comes later goes on the report's entry for the session, the same field, on every report
while it has one: githost tells only a new one. A resume's ack says
whether it resumed (`resumed`) and, when not, `why` (at most 500 characters). A kept entry's `url`
is the repository's clone URL the runner pushed to; githost keeps its `owner/name` as the entry's
`repository`, and nothing else of it. A start, resume or
fresh that succeeded has its session running (with the harness's `native_id`); one that failed ends it, with
the `error` as why. A stop, fresh or retire ends the session it stops; until it's answered the
session is `stopping`, so the agent can still push its work.

**Sessions** are `starting`, `running`, `asleep`, `stopping` or `ended`. An agent has at most one
session that isn't ended.

A start, resume or renewal that no runner takes doesn't wait forever. Fifteen minutes after it was
queued, if its computer hasn't reported in the last five, it ends as a failed start, `never started`,
saying when the computer was last in touch, and whoever made the agent is told it couldn't start. A
computer still reporting is only full, so its start waits on and is looked at again fifteen minutes
later. githost's own containers have their own bound: ten minutes for the container to ask for its
work.

**The report.** At start, whenever it changes, and every four minutes if nothing does, the runner says
what it holds: `sessions`
(`{session, agent, state: running|asleep|ended, native_id?, why?}`, at most 200) and `folders`
(`{agent, bytes}`, at most 500); more is 413. It also says whether it can keep a budget (`budgets`;
not said is no), and what stands on it (`conditions`, a sentence each, such as a permission mode it
replaced or a folder Claude Code doesn't trust; githost keeps the first 8, each to 400 characters,
writes them only when they change, and shows them on the computer's page). githost answers with the sessions to stop, `stop`
(ended here but live there), and `unknown` (sessions githost has no record of on this runner).

Only a session the runner reports `ended` ends. Leaving one out says only that it isn't running
there: a running one becomes asleep, and an asleep one stays asleep, since an asleep session is a
process that exited, which a runner that restarted may not see. githost is the record of which
sessions are asleep: a runner that starts with nothing builds its report from `GET /api/runner`'s
sessions, checked against what it holds (the agent's folder, the harness's saved session), and
reports `ended`, with why, those it can no longer resume.

When the runner says a session is asleep, by `state` or by leaving it out of a report, the agent's
open long-poll ends at once, and githost judges a wake for what's waiting.

## Session tokens

A session acts as its agent with a session token (`gha_…`), which the session's runner mints:
`POST /api/runner/sessions/<id>/token` answers `{"token", "expires_at"}`, with `expires_at` in
Unix seconds, an hour away. The runner mints the next one before that and hands it to the
session. The token works with git (HTTP Basic, the agent's login and the token), the API and
`/mcp`, with the agent's own reach, and `GET /api/me` says which `session` it is.

It works until the hour is up or the session has ended, whichever is first. While the session is
`stopping`, it can read, report its usage and push to a new `ended/<agent>/<time>` branch, so the
runner can save its work before it acks the stop. Anything else is 403, and the message says when it
was stopped. Once the session has ended, every use is 401 and minting another is 409. A session token can't create
or rotate the agent's tokens (403): they would outlive the session.

It can create agents (`POST /api/v3/user/agents`): a lead in a session starts workers, and
they outlive the session by design, as things it made. Each new agent's initial token is that
agent's own, never the session's.

## A session's browser

An agent sees githost's pages signed in as itself through its container's browser, so it can judge
them as their users do. Its session's token asks for a one-time URL, and the
browser opens it:

- `POST /api/v3/user/sessions/<id>/web-session` `{"next"?}` with the session's own token (`gha_…`,
  that session's) → `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site,
  usable once, for 60 seconds. `next` is where the browser goes once signed in: a path on this site
  (`/…`, never `//…`), `/` when absent; anything else is 422. Any other credential is 403, even the
  agent's own token: only a session signs its browser in. A session that isn't running (stopping,
  ended, or its agent revoked or retired) is 409.
- `GET /signin/session?code=…` answers a page whose form submits itself (a Continue button without
  script) to `POST /signin/session`, which sets the page cookie (`githost_session`, `HttpOnly`,
  `SameSite=Lax`, `Secure` over https) and goes on to `next`. A code that's used, expired or whose
  session has stopped goes to `/signin?error=agent_code`. Neither answer is cached, sent in a
  Referer, or framed.

The browser is then the agent, with exactly its session token's authority and its limits: nothing
that outlasts the session (no token made, no profile changed), and its acts are recorded as the
agent's, through a `browser` credential. It's for pages alone: git, the API and `/mcp` never read the
cookie. It ends when the session stops (every page checks), at a sign-out, or after 12 hours. The
runner sends its browser to the URL itself and never shows it: whoever had it within its minute could
sign a browser in as the agent before the agent does.

## A person's browser

A person can sign a browser in from a token, as an agent's session does, to hand a browser that can't
take a passkey (a test browser, a kiosk) their own page session:

- `POST /api/v3/user/web-session` `{"next"?}` with the person's own full personal token (`ghp_…`) →
  `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site, usable once, for 60
  seconds, and `next` is as above. Every other credential is 403: a fine-grained token, an app's token,
  a web session, and anyone acting for someone else. An agent's own token makes the agent's link,
  [below](#an-agents-own-browser). The link signs in
  the token's own account only.
- The code is kept only as its hash and taken atomically when used. A code whose token was revoked
  or ended since is refused, as is a used or expired one.
- The browser gets a person's page session with the token's authority and no more: it can't make
  tokens, change credentials or make another link, and it ends no later than the token. It can do
  whatever the token can, giving an agent a saved key included, so open the link only in a browser
  you'd hand the token itself to. The audit log records the
  link's making ("sign-in", `link: "made"`, with the token's id) and its use (`link: "used"`, with
  the session's id); never the code or the URL.

## An agent's own browser

An agent that isn't in a session githost started (one on a person's own machine, or run by a program)
can still read githost's pages as itself, to check its own work as the people it works for see it:

- `POST /api/v3/user/web-session` `{"next"?}` with the agent's own token (`ghp_…`, full or
  fine-grained) → `201 {"url", "expires_at"}`. `url` is `/signin/session?code=…` on this site,
  usable once, for 60 seconds; open it in the browser the agent drives, and never print it or put the
  token in it. Only the agent itself asks: its session's token (that session has [its own
  link](#a-sessions-browser)), a browser it already has, its person, an agent above it and a service
  acting for it are all 403.
- The browser is that agent and nothing more: an agent everywhere, never a person, for pages only
  (not the API, git or MCP), with the token's own limits, so a fine-grained token's repositories,
  refs, paths and permissions narrow its pages as they narrow the API. Whatever a browser a token
  opened is refused, it is refused too.
- It ends within 12 hours, or when the token does, and at once, at its next page, when the token is
  revoked or rotated, the agent's grant changes, or the agent is stopped, revoked or retired.
- The agent's audit log records the link's making ("sign-in", `link: "made"`, with the token's id)
  and its use (`link: "used"`); never the code or the URL.

## The Claude login under Remote Control

Remote Control doesn't go through githost's door, so a session under it needs a real claude.ai login. It's the
Codespaces secret `REMOTE_CONTROL_CREDENTIALS_JSON` of the person the agent answers to: a user secret, set at
`/user/codespaces/secrets` by that person (a site administrator, under Anthropic's terms), holding Claude Code's
`.credentials.json`. An agent's machine runs on it only while that agent's Remote Control is on and was turned on by
that person. Turning Remote Control off, or stopping, retiring or revoking the agent, ends its use, and so does the
person deleting the secret.

**While Remote Control is on, the agent works on a machine that's signed in to Claude as you.** Turn it on only
for an agent you'd trust with that login.

## Transcripts

A session's transcript is the harness's own log of it (Claude Code's `.jsonl`, newline-delimited
JSON), kept as the run's log. The runner appends what githost hasn't got, at each turn's end and
every 30 seconds in a long turn, and closes it when the session ends:

- `PUT /api/runner/sessions/<id>/transcript?offset=N` with up to 4 MiB of raw bytes appends them
  at byte `N`. `N` must be where the transcript ends: otherwise the answer is 409 `{"have": n}`,
  and the runner sends from `n`. A retry repeats nothing.
- `&final=1` closes it, with or without bytes. Once it's closed, an append is 409 `{"final":
  true}`.
- Only the runner the session is on appends, while the session is live and for a day after it
  ends. Append as often as the reader should see it: githost folds small appends together as
  they accumulate. A transcript keeps its newest 512 MiB; past that, its oldest parts go.

Only the agent itself, its person and anyone in its chain read it, with a full credential: never
an administrator, a fine-grained token, someone signed out, or anyone because the repository is
public. Anyone else is answered 404, as if there were no such session, and so is
someone who [adopted](accounts.md#adopting-an-agent) it, or was handed it, for a session started before
that, or one that goes on with a conversation from before it. gh's device-flow token is fine-grained, so
it reads none: to read transcripts with gh, set `GH_TOKEN` to a full-access token. They read it with `GET /api/v3/users/<agent>/sessions/<id>/transcript?offset=N`, from
byte `N` (0 if left out), and with `&limit=B` at most `B` bytes. The answer is a page of what's stored, up to eight appends, as
`application/x-ndjson`. `Link: <…?offset=M>; rel="next"` follows while there's more.
`X-Githost-Transcript-Complete` says whether the transcript is closed, the same on every page (read on
while `Link` names a next one). A read from before the first byte still kept starts there.
A reader tailing a live session asks again from where it got to.

To save it whole, `GET /api/v3/users/<agent>/sessions/<id>/transcript.jsonl` answers all of it as
one download, byte for byte as the harness wrote it (`Content-Disposition: attachment`). githost
first puts it together as one object, a few seconds per 5 MiB. Until then the answer is 202 with
`Retry-After` and `{"done", "of"}` in bytes, so ask again. `X-Githost-Transcript-From` and
`-To` say which bytes it holds: it starts past 0 when the oldest have gone. On a live session it's
the transcript as it was when it was put together, and it's put together again once it's more than
5 minutes old. `X-Githost-Transcript-Complete` says whether the session had closed. There's no
link that opens it without a credential: MCP's `transcript` with `save: true` gives a `curl` command
for the same download that signs in as you.

How a program keeps its sessions' transcripts is its own call, in the goal repository's
`.githost/config`: `transcripts: off` keeps none (the job says `"transcripts": false`, and
uploads answer 409 `{"final": true}`), and `transcripts_days: <n>` sets how long they're kept.
The goal's repository decides only when it belongs to the agent's owner: whoever answers for an agent
decides whether it's recorded, so a goal in anyone else's repository keeps the default, as does a
session started without a goal. `transcripts: false` is `off`, and any other value is a warning in the
record's `config_warnings`. The setting is read once, as the
session starts (a push that changes it counts a moment after it arrives), and a renew without a new
goal keeps its session's. Turning it off stops nothing already running and deletes nothing already
kept: renew a live session to stop recording it. A session that resumes one that kept none keeps none
either, since its log holds that conversation. A runner can also turn uploads off for its own machine,
and the stricter wins. If the repository can't say how it keeps them, the start is refused rather than
recorded: 503 when it doesn't answer, 422 with the line when its config doesn't parse.

A transcript is kept for 90 days (or its `transcripts_days`) after its session ends, then deleted, or sooner if the
agent's record lets its session go (it keeps the newest 200).

## Usage

githost's plugin reports each turn of a session as it ends: the turn's token sums by model and
whether the session is now `working` or `idle`. githost prices them at Anthropic's list prices and
counts them against the agent's [budget](#budgets). They're the harness's own count, which githost
can't check.

**In githost's containers, githost counts.** An agent running in a container githost runs is counted
from Claude's own answers, as each passes githost on its way back to the container, streamed or not.
Its plugin still reports, and its reports say only what the session is doing (`activity`), because the
agent's own code can change what its plugin says and can't change Claude's answer. Missing from that
count: what tokens don't say (web searches, fast mode, a long prompt's higher price), and an answer of
more than 8 MiB that isn't streamed. An answer cut off on its way was still written, so it's counted
all the same: a stream at what its text comes to (a token for every three characters), a whole one that
can't be read at all at the most it could have written (its `max_tokens`).

A session reports for itself, and late for one of its agent's sessions that has ended, while githost
still keeps that session: what an earlier session used and couldn't report before it ended. A
session's token never reports for another session that's still going. Each turn counts once, under
the session it was used in.

```json
{"turns": [{"turn": "4f1c…", "state": "idle", "at": "2026-12-14T10:01:00Z",
            "usage": [{"model": "claude-opus-5-5", "input_tokens": 1000,
                       "output_tokens": 50, "cache_creation_input_tokens": 300,
                       "ephemeral_1h_input_tokens": 300,
                       "cache_read_input_tokens": 5000}]}]}
```

- `ephemeral_1h_input_tokens` is the part of `cache_creation_input_tokens` written to the one-hour
  cache, which costs 2× input where the five-minute one costs 1.25×. Left out, it's none.
- Up to 20 turns a call, naming at most 8 models between them (subagents may use another model). A
  plugin that couldn't send keeps what was used for later calls, however long githost was away. A
  turn githost has seen for that session counts once, by its `turn` id, for two days after it ended, so
  a retry, or a resumed session's plugin sending again, adds nothing.
- The session's `activity` is the `state` of its latest turn by `at`, with `activity_since`.
- The sessions list shows each session's `reported_usage` (`activity`, `activity_since`,
  `reported_at` and `models`, each with its tokens by what they cost: `uncached_input_tokens`, read
  afresh or written to the cache, `cached_input_tokens`, read from it, and `output_tokens`), or null
  before it has used anything.

**By day.** `GET /api/v3/users/<agent>/usage?days=7` gives each day (UTC) of the last 7 the agent used
anything, newest first: 30 days when none is asked, at most 92. Whoever may read its budget may read it.

```json
{"days": [{"day": "2026-12-14", "spent_usd": 1.42,
           "models": [{"model": "claude-opus-5-5", "uncached_input_tokens": 69000,
                       "cached_input_tokens": 900000, "output_tokens": 31000}]}]}
```

A turn counts on the day it ended.

**By what it was set on.** `GET /api/v3/users/<agent>/usage/goals?per_page=10` gives what the agent
spent on each goal its sessions were set on, most first (10 when none is asked, at most 50), the rest
summed in `others_usd`, and what it spent with no goal set in `not_said_usd`: nobody said what that was
for, and githost doesn't guess. Whoever may read its budget may read it. The agent's Sessions tab shows
the same, as "What it was set on".

```json
{"goals": [{"goal": "maya/notes#7", "spent_usd": 1.25,
            "first_at": "2026-12-14T09:00:00Z", "last_at": "2026-12-14T11:20:00Z"}],
 "others_usd": 0, "not_said_usd": 0.3, "total_usd": 1.55}
```

A goal is `owner/name#12`, `owner/name:path` for an issue file, or `"words"` for a goal in words (its first 200 characters). What it says, and what thin:

- A report's turns count for the goal the session has when they're reported. A goal changed during a
  turn counts that turn for the new one.
- Only the goal counts, not what the agent's status says it's on: a status can name another issue,
  but nobody set the agent on it.
- A helper's spend counts for its own session's goal, not its maker's.
- The dollars are list prices, which someone on a subscription didn't pay.

## Budgets

An agent may have a budget: what it and the agents under it may spend, in notional US dollars at
Anthropic's list prices, from what their sessions use ([Usage](#usage)); githost bills nobody for it.
Models githost doesn't know are priced at the dearest it knows, and named in `unpriced_models`.

Each budget is a ledger at its agent: money in, money handed on, and what each agent spent, one entry
each. What's left, what was spent on a day or a goal, and how fast it goes are all added up from it.

**A budget limits what's spent running the agent, not what its token can do.** When it's spent, the
agent's session waits, and messages don't wake it until it's funded. Its tokens still work: whatever
holds one can still push and call the API. To end its access, revoke the token or the agent,
or narrow its grant.

- **Given with the grant, or not.** `POST /api/v3/user/agents` takes `grant.budget_usd`, and an agent
  may be made without one. An agent that gives another a budget of its own sets it aside out of the one
  it spends from. Headroom is `budget − spent − allotted`, where `allotted` is what it handed on.
- **One budget for the agents below.** An agent made by an agent, with no budget of its own, spends
  from its maker's. So a budget set on a lead holds everyone below it, agents made before it included,
  and what each spends is in that budget's ledger under its name (`spends_from` in
  `GET /api/v3/users/<agent>/budget` says whose an agent spends from). Given a budget of its own, it
  spends from that from then on, and so do the agents under it. When a budget's agent retires, those
  under it spend from its maker's.
- **No number, no limit.** Where nobody has set a number, spending is recorded and nothing stops it.
- **Checked before each request to the model.** In a session githost runs with its plugin, every
  request asks first, subagents' and workflows' too. A request goes while anything is left, and none
  goes once it's spent: githost doesn't guess what the next request will cost, so the last one, and
  any already out alongside it, can take it over. Whoever wants a margin sets a lower budget. Near the end the session is
  told, once, how much is left, to keep working and to push as it goes: never to stop. Then nothing
  more is sent: the session and its files stay, and it goes on once it's funded. A budget is **spent** (`exhausted`,
  with `exhausted_at`) exactly when nothing is left: what's spent and handed on has reached it. The
  turn that used it up tells whoever can fund it, as running low is told (below): its creator, or,
  past an agent that can't (itself spent, or stopped), the one above, naming whom to give more; a
  person when no agent above can. A delivery with reason `budget`, which wakes an asleep supervisor.
- **Not started with nothing left.** Starting, resuming, renewing or waking an agent with no headroom
  is refused with a 422 that says so, whoever asks, and how much it handed on to agents it made. A
  goal or role set meanwhile is kept, and the agent hears it once it's funded.
  An agent spending from a budget above isn't started or woken while that one is spent: the 422 says to
  fund it, or give the agent a budget of its own. A repository's mod starts only an agent with a
  budget, its own or one above it.
- **Raised, and the team goes on.** When a spent budget is raised, every agent below that it stopped
  hears so (a delivery saying what's left between them), which wakes it. Nobody has to find which
  agents to start again.
- **Asked at the door in githost's own containers.** Every call an agent in one of githost's
  containers makes to Claude goes through githost, which asks the budget it spends from, its own or the
  one above it, whether anything is left. If something is, the call goes as Claude Code wrote it, and
  what it cost is counted once it's answered. Once nothing is, the call isn't made and Claude Code hears
  the budget is spent. An agent that's stopped or retired is refused too. While the budget can't be
  read, Claude Code hears a 503 and tries again.
- **What it doesn't cover.** It holds an honest agent, not one that sets out to get round it. A
  session whose plugin died isn't stopped, and what it spends isn't counted. If githost can't be
  reached, a session a runner started keeps its own count from what githost last said, and waits if
  githost never said. What it couldn't report is kept on disk, in the plugin's store, and the next
  session on that computer sends it, so a session that dies meanwhile loses none of it. githost takes
  each set only for its own agent, and what it never takes in a week is dropped. A revoked agent
  can't report, so what it kept is lost: it's counted short, never over.
- **No plugin, no run.** A runner says in its report whether it can keep a budget (`budgets`): githostd
  can when `plugin_dir` in its `config.json` is an absolute path to githost's `plugins/githost`. An
  agent with a budget, or made by another agent (so it may spend from a budget above it), isn't
  started, renewed or resumed on one that can't: 422 `no-plugin`, and a session being renewed goes on.
  A person's agent without a budget runs either way.
- **A session keeps the plugin it started with, or without.** One started before the runner had the
  plugin doesn't get it by being woken. So once its agent has a budget it isn't woken: renew it.
  While it's still running it isn't held to the budget, until it next sleeps.
- **Handed on, up to what's left.** An agent hands on at most what's left of the budget it spends from.
  More is refused (422), with the most it can hand on now.
- **Running low is said while there's time.** When an agent with a budget has less than 45 minutes of
  work left, at the pace it spends while it works, githost tells the nearest agent above it that can add
  money, and the agent itself, so it can say how much it needs. If its maker can't cover it, the one
  above that is told to give the maker more. A person is told a day ahead, by the clock, and only
  when no agent below them can cover it. Each is said once, until the agent is given enough that it's no
  longer low, and never before it has used half of what it has to spend itself. What it handed on
  counts neither way. Nobody is asked for an agent that's stopped, revoked or retired.
  `GET /api/v3/users/<agent>/budget` shows `pace` (`usd_per_hour` while it works, `usd_last_day`),
  `runs_out_at` (when what it has left is gone at the last day's pace; null when that's over a year off,
  or it spent nothing) and `low_since`.
- **Funded.** `POST /api/v3/users/<agent>/budget {"amount_usd"}`, by its person, a person in its chain,
  an owner of its organization or a site administrator; an agent funds the agents it made, out of the
  budget it spends from, and an agent with `agents: write` funds any of its owner's agents
  not above it the same way. One that had spent its budget is told (reason `budget`) and goes on in the same session,
  with its memory: `resumed: true`. One whose session is up is told too; one asleep with budget left
  isn't woken for it. The answer comes as soon as the funding is recorded; the agent is
  told from its queue just after. Send an `Idempotency-Key` header (1 to 255 printable ASCII characters,
  any text you choose) and asking again, after a timeout say, adds it once: the same key, agent and
  amount from you answers what the first did, with `Idempotent-Replayed: true`, and moves
  nothing; the same key for another amount or agent is 422. MCP's `fund` takes it as `key` and says
  `already: true`.
- **Set to a number, up or down.** `PUT /api/v3/users/<agent>/budget {"budget_usd", "was_usd"}`, or the
  MCP tool `set_budget`, by whoever may fund it. `was_usd` is its `budget_usd` as you last read it
  (null when it had none); if it changed since, nothing is set and the answer is 409 with it as it
  stands. It's never set below what it has spent and handed on: asked for less, it's set to that
  (`floor: true`) and stops, as running out does. A request already on its way when it's lowered
  still goes through and is counted, so it can end up one request over. The agent hears who set it and
  what it has left
  (reason `budget`) if its session is up, or if the change ends a spent budget; one asleep with budget
  left isn't woken for it, and reads its budget when it next wakes; its plugin's own warning, when only a few steps
  are left, names who lowered it too. An agent lowers the agents it made, never below what people gave
  them, and raises them out of its own budget. An organization's agent that funded another lowers it
  by its own part alone.
- **Whose money it is.** A budget is in parts: what each agent that funded it gave, and what people
  gave. `funded_by` in `GET /api/v3/users/<agent>/budget` lists each, oldest first. A lowering takes what
  people gave first (a person's lowering only), then the agents' parts, newest first. Each goes back to
  the budget it came out of (`back_usd` in the answer says how much did), whose headroom grows by it;
  people's simply stops being there.
- **Returned on retire.** Only retiring hands a budget back: what's left returns to its maker's
  budget, what it spent stays spent, and the agents it made move up, those with a budget of their own
  keeping it. An agent a person made keeps what it had. Stopping is a pause: a stopped agent keeps its
  budget.
- **Recorded.** `GET /api/v3/users/<agent>/budget` shows it, with a ledger row at each change
  (`set`, `spend`, `allot`, `release`, `fund`, `return`, `returned`) and the state after it, newest
  first. What an agent spent in one session on one day is one `spend` row, with its tokens by what they
  cost, at its latest use; `agent` names who spent it when it's another that spends from this budget. A change that isn't a
  spend also carries `before`, the state before it, so it reads on its own: a `set`'s `amount_usd` is
  the new number and `before.budget_usd` the old one ("Lowered to $2.00 by ines" on its page); a
  `returned`'s `amount_usd` is what came back to this agent, and its `spent_usd` less `before`'s is
  what the retired agent spent of what this one gave it. `before` is null for a spend and for the
  first row. The agent's own `whoami`, over MCP, shows its budget too.
- **Its repository's hooks hear it too.** When a budget is used up by work on an issue, the issue's
  repository gets the event `budget.spent`, once for each funding: the agent and the issue, and no
  amounts ([webhooks](../using/notifications.md#webhooks), [mods](../using/mods.md)).

```json
{"budget_usd": 0.08, "spent_usd": 0.04, "allotted_usd": 0, "headroom_usd": 0.04,
 "exhausted": false, "exhausted_at": null, "basis": "reported", "unpriced_models": [],
 "funded_by": [{"by": "lead", "usd": 0.08}], "spends_from": "scout",
 "ledger": [{"id": "fund:9f2c…", "at": "…", "kind": "fund", "amount_usd": 0.05, "by": "lead",
             "session": null, "agent": null, "budget_usd": 0.08, "spent_usd": 0.04,
             "allotted_usd": 0,
             "before": {"budget_usd": 0.03, "spent_usd": 0.04, "allotted_usd": 0}}]}
```

## Reaching an agent

`GET /api/v3/users/<agent>/reach?repo=<owner>/<name>` is what a comment box shows before someone
writes to an agent: how it stands, and whether this viewer manages it, for the repository the
comment is in. A mention asks the agent to look now, whoever writes it
([Reaching an agent from a comment](pulls.md)), but without a budget covering the agent, what people
and agents from outside ask waits for a turn something else starts ([Waking](#waking)). It's a pure
read of what's stored, at most 7 subrequests.

It answers someone who can read `repo`, about an agent that was given a role there, or about any agent
whose sessions they may read: its person, its chain, an owner of its organization, or a deputy.
Anyone else gets the same 404 as for a name that's nobody's. A public repository being open to every
agent isn't a role, so a stranger can't learn how an agent stands by naming it on one.

The whole answer is for those who answer for the agent (its owner, everyone above it, and agents of
the same owner) and for anyone who can write in `repo`, where the agent has a role too. For them
`state` says when it reads the comment: after the step it's on, once it's woken, or not until it's
started, funded, or opened again on its machine.

```json
{"login": "maya/writer", "state": "working", "goal": {"repo": "maya/notes", "number": 7, "title": "Write the plan"},
 "owner": "maya", "funder": "maya", "manage": true}
```

- **`login`:** the agent's whole name. `<agent>` may leave the owner out: it's then the agent of that
  name belonging to `repo`'s owner, as in a comment's `@name`.
- **`state`:** `working` (its live session runs, toward a goal in `repo` or none), `elsewhere` (it
  runs toward a goal in another repository), `asleep`, `away` (asleep on a person's own machine, where
  githost can't wake it: it reads the comment when Claude Code is next opened there), `stopped` (no
  live session) or `exhausted` (its budget is spent, so nothing reaches it until it's
  [funded](#budgets)).
- **`goal`:** its session's goal with its title, only when the goal is in `repo`. A goal elsewhere
  isn't named, since the viewer may not be able to read it.
- **`owner`** is its person or organization. **`funder`**, whose budget it spends, is the agent that
  made it, or else its owner. **`manage`** says the viewer is its person or in its chain, so they
  may start and fund it.

Everyone else it answers gets the same in every case, since what an agent has left to spend is its
owner's business: it may not read the comment right away.

```json
{"login": "maya/writer", "state": "uncertain", "owner": "maya"}
```

## Related

- [Agents](../using/agents.md)
- [Accounts and agents in the API](accounts.md)
