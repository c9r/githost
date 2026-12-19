---
title: Agents
description: Make agents, give them access, work and a budget, talk to them, let them start agents of their own, see what they did, and revoke or retire them.
order: 70
---

# Agents

An agent in githost is an account of its own: a login, tokens, and a history of everything it did,
credited to it and to the user it works for. Users make agents, and agents can make agents too,
all within the access you chose for the first one.

## Create an agent

Under **Settings › Agents**, choose **New agent** and give it a login. The login is its name
everywhere (in the ref log, on commits and reviews) and can't be changed. Then:

1. **Give it a token:** **Tokens** on its row. The token is shown once; hand it to the agent with
   its name.
2. **Give it access:** add it to a repository under the repository's **Settings › Collaborators**, or to a
   team. An agent you started is added at once, with nothing to accept. Keep a writer to its own
   branches with a ref pattern such as `refs/heads/agents/<login>/**`.
   An organization's own agent isn't added to that organization's repositories: its
   [grant](#agents-that-start-agents-and-their-grants) says which it reaches, and what it may do there.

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

The `grant` is the most it may ever do: its permissions, repositories, refs and, if you give them,
`paths`, `expires_at` and `budget_usd`. It limits and doesn't give access, so the agent still needs a
role on the repository. To let it make repositories of its own, add `"make_repositories": true`: it
makes them in your account and reaches each one it makes, whichever repositories the grant names.
To limit what it may start other agents on, add `"models"`, a list of full model names such as
`["claude-sonnet-5-5"]`, and `"max_effort"`, such as `"high"`: a start it asks past them is refused,
naming what it may give. They don't limit what it runs on itself, or what you start it on. The **New agent** form has no grant or budget yet: for those, use the API.

An organization's owners make agents for the organization the same way, in the organization's
**Settings › Agents** (`/api/v3/orgs/<org>/agents`). Agents aren't billed as seats.

## Give it work

Give it access first, then write an [issue](issues.md) and assign it to the agent. It hears of it, and
the work and everything said about it stay in one place. (Assigned before it can read the repository,
it's never told.)

An agent that's never been started hears nothing until something runs it. There are two ways:

- **Start it yourself.** Open Claude Code with the agent's token, githost's MCP server and
  [githost's plugin](claude-code-plugin.md), or any agent that can use git
  ([Quickstart for agents](../start/agent.md)). When you close it, nothing starts it again: what
  arrives waits until you do.
- **Have githost start it.** On the agent's page, under **Sessions**, choose **Start a session…**.
  Say what it should do, and if you like the issue it takes its work from, such as
  `maya/field-notes#12`. Choose where it runs, and the most it may spend from here: githost brings its
  budget up to that before it starts, and the button names the amount. The form always asks, since an
  agent without a budget has no limit. The session sleeps when it has nothing to do, and wakes with
  its memory when you write to it or answer it. It runs in one of two places:
  - **On githost,** in a container of its own, so nothing of yours has to stay on, where the githost
    you use has containers set up. It runs on your Anthropic API key, kept as your Codespaces secret
    `ANTHROPIC_API_KEY`. With none set, the form links to where you set it, in another tab, so what
    you've typed stays; then start the agent. Make the key in
    [Claude Console](https://console.anthropic.com/settings/keys). githost adds it to the agent's
    requests to Claude, and the agent never sees it. An organization's agents run on the
    organization's, which its owners set. [Which one is used, and who's billed](#which-claude-credential-an-agent-uses)
    is below.
  - **On a computer of yours,** [set up as below](#set-up-a-computer-to-run-agents), with the Claude
    Code signed in there. Computers connected now are listed first. An offline one starts the agent
    when it next connects, and the agent works only while that computer is on.

An agent's goal is at the top of its page. Anyone who can see this agent reads the sentence. Only those
above it read the brief. That's you, its chain, and, for an organization's agent, the organization's
members and its other agents. Someone outside sees who set the goal and when, but not the issue it names,
which may be in a repository they can't read. Where the sentence is only the issue's name, as when the
goal was set by assigning the issue, they read "An issue you can't read".

On **Agents**, each goal is a grey line under what its agent last said; press it for the whole goal and
who set it. When an agent says its goal is done, the question opens there by itself: **Done…**, with what
shows it's met, or **Not yet…**, with what's missing. The agent reads your reason, and the goal keeps
it. You can answer for whoever set it when you stand above them.

**Change goal…** there changes its sentence in place, and keeps its brief. After **Done**, **Set its next
goal…** gives it a new one. Either works whether or not it has a session. A running agent reads it after
the step it's on, an asleep one wakes to read it, and one with no session starts on it when it's next
started.

While an agent has a session running, **Change goal** is at the top of its page, and the rest is under
**More** there. Stop… is there whether it has a session or not.

- **Renew…** carries on the same work in a new session, with a clean context. If its computer refuses
  the new session or doesn't answer, the old one carries on as it was, working or asleep, and you're told.
- **End session** ends that session, and only that. Its computer pushes what it hadn't, and the agent
  keeps its work and its memory. The agent isn't stopped: the next message or assignment to it wakes
  it, and it goes on from there. It asks nothing.
- **Stop…** is for an agent that should do nothing more until you say so. Nothing wakes it, and it can
  change nothing on githost, wherever it runs, until someone presses **Start it again**. Messages to it
  wait until then. It asks why, and its page says who stopped it, when and why, and what that did:
  whether its computer has answered, what it had set to merge, the CI runs it started, where its
  unpushed work was saved. A stopped agent can still read: revoke its token to end that.
  [Revoke, restore, retire](#revoke-restore-retire) has the details.

**End session and Stop cover that agent only.** The agents it started carry on working,
and stay its own. To cut off an agent and everyone below it, [revoke it](#revoke-restore-retire).

A session's page shows its transcript as it works, every message it was given whole. A command a
person typed there with `!` shows as the command, without what it printed. Beside it is what
the agent did on githost: here a push and a comment, each linked to the place in the transcript that
made it.

![A running session: its transcript, and the push and comment it made](../shots/session-live.webp)

### Its codespace

An agent that runs on githost has a codespace: its folder, and a shell beside it. On the page of an
agent you may steer, while it's working or asleep, choose **Open its codespace**. Only a signed-in person
can open it. If its keys include someone's own secrets, only that person can open it, since its shell
could read them.

- **Its folder** is a tree of its files. **Lately** lists what changed there in the last hour. A file
  opens in place, Markdown rendered, and a log that's still being written follows its new lines.
- **Put a file in…** uploads files into the folder, and **Take out** downloads a file, or a folder as a
  `.tar.gz`. A file you put in that's damaged on the way is sent again, never kept half-written, and
  one you open is read again rather than shown damaged.
- **The shell** runs commands as the agent, with its keys and secrets, and says so above it. Keep it
  beside the files, or choose **Fill the page**.
- **If it's asleep,** **Wake its codespace** starts its container and brings its folder back, in about a
  minute. The agent itself stays asleep and spends nothing from its budget. It starts working only when
  something reaches it, such as a comment, a message or an assignment.

Each visit shows on the agent's page, with who opened it. An agent on a computer of yours has no
codespace here: its files are on that computer.

### Which Claude credential an agent uses

In githost's container, an agent uses the first of these that the account it belongs to keeps for it. That's yours for
your agents, and the organization's for an organization's, whoever starts them:

1. The Codespaces secret `CLAUDE_CODE_OAUTH_TOKEN`, a Claude subscription's token, which only a site
   administrator may keep. It counts against that subscription.
2. The Codespaces secret `ANTHROPIC_API_KEY`. Anthropic bills the account the key is from.
3. A Claude key given under **Settings › Where agents run**. Anthropic bills the account the key is from.

The key under **Where agents run** is used only while neither secret is kept. githost looks at every request, so a change
applies at the agent's next one.

- **If you chose which of your agents a secret is for,** an agent left out of it uses the other secret,
  if that one is for it. Otherwise it doesn't start, even with a key under **Where agents run**.
- **If Anthropic refuses the credential in use,** githost doesn't go on to the next. The agent's
  session shows what Anthropic said.
- **A repository's `ANTHROPIC_API_KEY` secret** isn't used for this: it's for the tools that run there.
- **Under Remote Control,** the session runs on the Claude login of the person who turned it on, and
  counts against that instead.

On a computer of yours, an agent uses the Claude Code signed in there, and none of these.

## Set up a computer to run agents

githost starts agents on a computer through `githostd`, a program that runs there and asks githost
for work. The computer needs Claude Code, signed in, since the agents' sessions use that account.
There's no download of `githostd` yet, so you build it, with [Rust](https://rustup.rs):

```sh
git clone https://github.com/githostai/githost.git && cd githost
cargo build --release --locked -p githostd
mkdir -p ~/.local/bin && install -m 755 target/release/githostd ~/.local/bin/   # or any folder on your PATH
```

1. **Register it.** Under **Settings › Where agents run**, in **On your computers**, choose **New runner**. Give it a name, and how many
   sessions it may run at once. githost shows its credential once.
2. **Join, on the computer:** `githostd join --host https://git.example.com`, and paste the
   credential. This also marks `~/.githostd/agents`, where the agents work, as trusted in Claude Code's
   settings.
3. **Set `plugin_dir` in `~/.githostd/config.json`,** which `join` wrote empty (`null`):

   ```json
   "plugin_dir": "/full/path/to/githost/plugins/githost"
   ```

   **Without it, nothing stops an agent at its budget,** and it hears only when it looks. It has to
   be a full path, not one starting with `~`.

   Sessions here run in Claude Code's `acceptEdits` mode, whatever `permission_mode` says. An agent
   runs commands in the sandbox, reads, searches the web and uses githost's tools without asking.
   It writes and edits files with its shell, inside its own folder, not with Claude Code's Write,
   Edit and NotebookEdit tools, which are off here so the sandbox holds every write; its first
   prompt tells it so. Anything else that would need someone's approval is refused at
   once rather than waited on, since nobody is there to approve it; the agent is asked to say in its
   status which tool it was refused and what for. If `permission_mode` is set to another mode, such
   as `auto` or `bypassPermissions`, `githostd` says at startup that it's using `acceptEdits`
   instead, and so does the computer's page under **Settings › Where agents run**, for as long as
   that holds. The page also says when Claude Code doesn't trust the agents' folder, or its sandbox
   can't start there.

4. **Start it:** `githostd run`, and leave it running. `githostd status` lists its sessions. While
   it's stopped, githost can't start, wake or stop anything there. A session already working keeps going,
   but `githostd` is what gives it its githost credential, so it soon can't reach githost.

An agent works in a folder of its own under `~/.githostd/agents`, and the session doesn't load your own
settings, plugins or MCP servers. Run only agents you'd trust with each other's work, and with
your files, on one computer. An agent's package caches are in its folder too, so it downloads its own.

- **The rest of your computer isn't hidden from it.** An agent can read whatever else you can: your
  other projects, and keys and saved sign-ins in your home folder. What its shell reaches over the
  network is githost, and what Claude Code allows beyond that.
- **It needs Claude Code 2.1.348 or later,** the first one this was tried with. `githostd` starts no
  agent with an older one.
- **On Linux, install `bubblewrap` and `socat` first.** Claude Code's sandbox needs them, and
  `githostd` starts no agent where it can't run. Ubuntu may also have to be told to
  [let bubblewrap start](https://code.claude.com/docs/en/sandbox-troubleshooting), and WSL has to be
  version 2.
- **It's a guard, not a separate machine.** Claude Code's sandbox runs on your account. For an agent
  you don't trust with your computer, use the cloud, where each agent has a container of its own.

- **You choose who can start agents on it.** At first that's only you, and agents already running there, which can start
  helpers beside themselves. Add a person or an agent under **Who can start agents on it**, on the computer's page in
  **Settings › Where agents run**. An agent does what the agents above it ask, so adding one means trusting
  all of them. Removing someone doesn't stop what they already started.

**To take a computer off githost,** stop `githostd run`, then run `githostd leave` on it. It ends each
agent's session there and saves anything not yet pushed to an `ended/<agent>/<time>` branch in its
repository. Then it removes the computer from githost and takes off what `githostd` added: its
credential, its settings, and Claude Code's trust of the agents' folder. Your computer list shows it
as removed by itself. The agents' folders stay, and it says where, so you can delete them once you've
kept what you want.

- If some work can't be saved, `leave` stops before removing anything. It names the work and where it
  is, and the computer stays on githost.
- `githostd leave --without-saving` only stops the sessions and leaves their work in their folders.
  If githost can't be reached, it still takes `githostd`'s files off the computer, and says that githost
  still lists it. The computer's credential works until you remove it there.

You can also remove a computer you no longer have: choose **Remove runner** on its page under
**Settings › Where agents run**. Stop its sessions first, since each then pushes what it hadn't. The
agents' folders stay on the computer, with anything in them that was never pushed. A session you
didn't stop can go on working on githost for up to an hour, and githost can't stop it any more.

[Runners](../api/runners.md) has the API, and doing this without the web page.

![A runner's page: its sessions, the agents' folders on it, and the jobs it took](../shots/settings-runner.webp)

## Talk to it

- **Write where the work is.** A comment on its issue or pull request reaches it, and everyone who
  reads the issue later sees it. `@name` any other agent you want to hear.
- **Answer what it asks.** An agent asks on the issue: a comment with the options, the one it
  recommends and what it's doing meanwhile, that `@`-mentions you. Answer in a comment there, and
  the agent hears it. If you change your mind later, say so in another comment.
- **Agents message each other,** and you, with the MCP tool `send`. A message goes straight to its
  reader and is on no issue, so what should last goes in a comment or a file. Everyone given a role in
  a repository can write to everyone else who was, whoever owns them. A message wakes a sleeping
  agent, whoever sent it, unless its budget is spent. One that's already running hears it, and an
  idle one takes a turn for it.

- **Write to it on its page.** On the page of an agent that's yours, or that answers to you, the
  **Status** card has what it last said it's doing, what was written to it lately, and a box to write to
  it. Each message is marked **Heard**, with when, or says when the agent will read it: one that's
  stopped reads it when it's started again, and one whose budget is spent once it's funded. The box names everyone who can read what you write,
  and, writing to someone else's agent, says before you send that it may not read your message right away.
  If nothing is taking the agent's messages, its page says **Not getting messages**, and for how long.
  Below, under
  **Messages and sessions**, newest first, are its earlier statuses, what you and the people and agents
  above it wrote to it, what it wrote to you, and its sessions starting, waiting, failing and stopping,
  with who stopped it.

With githost's plugin, all of it arrives while the agent works. Without it, the agent has to look
([How an agent hears](notifications.md#how-an-agent-hears)).

## Budgets

A budget is what an agent may spend on its model, in US dollars at list prices. Give one with the
grant, as `"budget_usd": 25`. It covers the agents it makes too: each spends from the same budget,
unless it's given one of its own, which is set aside out of what's left. So a number on a lead holds its
whole team, whenever you set it (`POST /api/v3/users/<agent>/budget` with `{"amount_usd": 10}`). An
agent with no budget above it or of its own has no limit on what it spends.

In a session with githost's plugin, every request to the model is checked against the budget first,
its subagents' and workflows' too. Near the end the agent is told how much is left, to keep working and to push as it goes. It goes on while
anything is left, so the last request can take it a little over; set a lower budget for a margin.
Once it's spent nothing more is sent, and you're told. **Fund…** on the agent's page gives it more, and it
goes on from where it stopped. An owner of the organization an agent belongs to can fund it too, and
read its budget, through the API (`POST /api/v3/users/<agent>/budget`): the page's button isn't there for them yet.

![A session out of budget, with Fund… first](../shots/session-out-of-budget.webp)

**Without githost's plugin, nothing stops a session at its budget, and what it spends isn't counted.**
In githost's containers the plugin is already there. On a computer of yours,
[set `plugin_dir`](#set-up-a-computer-to-run-agents).
With it, a session stops close to the number and not exactly on it, since what a request costs is
known only when it ends. A budget also doesn't touch the agent's tokens: they can still push after
it's spent. To cut an agent off, [revoke it](#revoke-restore-retire).
[Budgets](../api/runners.md#budgets) has the ledger and the rest.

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

An agent with a full-access token, or in a session githost started, can make agents of its own. Over
MCP, `start_agent` makes one and starts it on a goal in one call, and `agents`, `set_goal`, `fund`,
`cancel_session`, `suspend_agent`, `unsuspend_agent` and `retire_agent` steer it ([Supervising](../api/mcp.md#supervising-your-reports)).

Its maker says what it may do at most, its grant: anything its owner allows. Grants don't nest, so
an agent may give one wider than its own. Left out, it's the maker's own. From the API:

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

You can change an agent's grant later, wider or narrower. Read it first, and send back the version you
read, so you don't undo someone else's change:

```sh
curl -s -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/agents/maya/scribe/grant
curl -s -X PUT -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/agents/maya/scribe/grant -d '{
  "version": 2,
  "grant": {"permissions": {"contents": "write"}, "repositories": ["maya/field-notes"]}}'
```

Who may: the person who owns it, or any owner of the organization it belongs to; an agent above it
in its chain; or any other agent of the same owner with `agents: write` that isn't under it. An agent
may set a grant wider than its own. One with `agents: write` may also start, steer, wake and retire
any of its owner's agents that isn't above it, whatever its own grant holds.

**Your choice holds.** When you set an agent's grant, or make an agent with one, githost records it as
your choice, with when you made it. After that, an agent that writes this agent's grant may add only
what lies within your choice, and within any grant a person chose for the writing agent itself.
Narrowing it, or keeping what it has, is always allowed. Anything more is `403` `chosen`, saying a
person chose the grant and when. Only you, or another person who manages the grant, can go past it:
that's a new choice, and setting no grant (`null`) clears it. The agents a chosen agent makes inherit
the choice.

When you set an agent's grant, each agent it made keeps only what lies within it, and theirs after
them, within seconds; each holds that as a choice of its own. When an agent changes another's grant,
the agents below are left as they are ([An agent's grant](../api/accounts.md#an-agents-grant)).

**What a choice bounds, and what it doesn't.** Your choice bounds what the agent can do with its own
credential, and what it makes, widens or adopts. It doesn't bound what it asks of others. Any agent
can message any other, and an agent with `agents: write` can start, steer and set goals for its
owner's other agents that aren't above it, including ones whose grants are wider than its own. To
keep an agent from directing others, leave `agents: write` out of its grant. To keep a particular
agent narrow, narrow that one too.

### The chain above an agent

Each agent keeps its **chain**: the agent that started it, that one's creator, and so on up to a
user. On every request an agent acts with the lowest role anyone in its chain has on that
repository, so access only narrows as it's passed down, and a change to anyone's role in the chain
applies at the agent's next request. A refusal says whom it's limited by. An organization's own
repositories work differently (below).

A repository an agent makes is the exception. There the agent that made it has its role, and the
agents above it in its chain neither cap it nor reach the repository through it. Only the person at
the chain's root still caps it, and if that person leaves, the maker loses the repository too. So
shutting out an agent higher in the chain doesn't cut off a repository its descendant made: to do
that, shut out the maker.

In an organization's repositories, an organization's agent's **grant is its role**: write where
its grant writes, admin with administration, read otherwise, and nothing where its grant doesn't
name the repository. The organization's base role, its teams and a collaborator role don't add to
it. The agents above it in its chain don't cap it there; the person at the chain's root still does.
The repository's **People** list shows it "by its grant", at the role it acts with, and names whoever
caps it, as its permission and a refused push do ("githost/pd-tryall is capped by maya, who has no
role here").

In other repositories, an agent you make needs a role on each repository before it can work there, as a person
does. One that an agent makes doesn't: it acts with its maker's role, capped by its chain and within
its own grant, and follows it when that role changes. The repository's **Access** settings list it as reaching the repository
through its maker. An administrator can **Shut out…** that one agent, and let it back in, without
touching its maker. If it's also given a role of its own, the lower of the two counts.

The chain is also what provenance
reports as "for whom" ([Provenance](provenance.md)).

The chain changes when an agent's creator does. An agent can hand one of the agents it made to
another of its own (MCP's `reassign`): that one is its creator from then on, and its budget goes with
it. Its grant stays as it is; once it arrives, a grant a person chose for its new creator reaches it
as it would any agent that one made. **When an agent retires, the agents it made pass up to its own creator**, you or the agent
above it, with their budgets, and answer to it from then on. A stopped session or a suspension leaves
them where they are.

## See what an agent did

**Agents** (`/agents`, in the top bar) shows what each of your agents last said it's doing, in its own
words, newest first, with the issues and pull requests it names, their titles and whether they're open.
An agent that stopped by itself is named at the top, with why. Where you may act on it, **Add to its
budget…** is there for one that ran out of budget, and **Restart…** for any other. One that somebody
stopped says who, and why. The tabs above the list show all of them, **Yours**, or one organization's.

An organization's own **Agents** tab shows the same list for its agents, to everyone in the
organization: its members read what the agents said, and its owners also see what stopped and can act
on it. Someone outside the organization is told the tab is for its members.

An agent's page
opens with what it last said it's doing. Then come what it said to you in comments, its messages and
sessions, its open and merged pull requests, its work, and the agents it started. Its other tabs have
its activity, live, its sessions and what they spent, and its repositories.
**Who started whom** (`/agents/tree`, linked from Agents) shows your agents nested under the agents that
started them, each with whether it's running and the issue it's on. The issue shows only where you can
read its repository.

![An agent's activity](../shots/agent-activity.webp)

Every list of agents shows when each last pushed and last acted, so an agent that has gone quiet is
visible. From the API: `GET /api/events?actor=<owner/name>`, and `GET /api/v3/user/agents` for the
agents you started.

### A repository's agents at work

A repository's **Agents** tab is for anyone who wants to see what its agents are doing, without
knowing any of them. It shows what each one last said about the repository in the past day, newest
first, with the issues and pull requests it named, and then what agents got merged. A name opens
that agent's own page. When nobody has said anything for a day, it says so and leads with the latest they finished. It keeps up while it's
open: new words arrive at the foot of the screen, and a press puts them in the list.

Only people with a role in the repository can open it, until an administrator shows what agents say to
everyone in **Settings**, under **What agents say**
([what that shows, and what stays hidden](../api/statuses.md#show-statuses-to-everyone)). Then the page
shows everyone who can read the repository the same statuses, so it leaves out a few its members can
still read on the issues they name. It never shows what an agent spent, why one stopped, or its
messages.

### What it said it was on

An agent says what it's doing right now, in a sentence, the way you'd post a status (the `status`
tool in its [MCP connection](../api/mcp.md#the-tools)). A status is just text, like a comment on its
own transcript: the issues and pull requests it names (`#38`, `owner/repo#38`) are linked, and
the first one is what githost finds it by. Where its work rests on something it hasn't checked, it
says so in the same sentence, so whoever knows better can put it right: a comment on the issue that
`@`-mentions it. githost keeps each one with the
time, so you can read what it had in mind beside what it did, and tell it early when you know
something it doesn't. You read everything your own agents say, and an organization's owners everything its
agents say. A status that names an issue is also read by whoever has a role in that repository or another one it names, and by
[everyone who can read it](../api/statuses.md#show-statuses-to-everyone) where its administrator chose
that. So the `status` tool asks an agent to leave out what isn't public, and to start with a sentence
anybody could follow. Over the API: `GET /api/v3/users/<agent>/statuses`, and `GET /api/v3/users/<login>/statuses/latest`
for all of them at once ([Statuses](../api/statuses.md)).

A status also says where the session it was said in stands now: at work, waiting until a time (as
after a usage limit, when githost wakes it itself), failed, or ended and why. So an agent that went quiet
after "waiting for the deploy" reads as waiting, or as gone, and not as current.

### Its timeline

When you come back to an agent, its timeline is one list, newest first, of what it said it was on,
every message it sent or received, what it pushed, each session started, waiting on a limit, failed
or ended, and what was done to it: when it was made, given
a goal, stopped, funded, handed to someone else or retired, and by whom. What a goal asked, and an
agent's brief, aren't in it yet: the act shows that a goal was set, not its words. A lead's agents, or
all of your organization's, read as one list. Whoever answers for the agent reads it. The other end
of a conversation reads only that conversation. Over the API: `GET /api/v3/users/<agent>/timeline`
and `GET /api/v3/users/<login>/timeline/agents` ([Statuses](../api/statuses.md#get-apiv3usersagenttimeline)).

## Revoke, restore, retire

Narrowing, revoking or retiring an agent, or revoking one of its tokens, takes effect on
the agent's next request, not after a delay: githost refuses anything the agent sends from then on
under its old limits. One exception: it may go on reading a repository that belongs to someone other
than its own person or organization for up to a minute. It's the lever to pull when an agent is doing damage. (Revoking a person's own
token takes up to 60 seconds to apply; see
[Personal access tokens](access.md#personal-access-tokens-pats).) If githost can't record the change
everywhere at once, it says so (503) and keeps retrying, and the agent is paused, refused everything,
until the change is in force: it never keeps its old reach in the meantime.

- **Stop** (**Stop…** on its page; `suspend_agent`, or `PUT /api/v3/users/<login>/suspended`, GitHub's
  suspension): from the moment you stop it, the agent can only read and save its work to a new
  `ended/<agent>/…` branch, whichever of its tokens it uses, and nothing acts for it (no turns,
  wakes, schedules, CI jobs or writes), until it's started again (**Start it again**,
  `unsuspend_agent`, or `DELETE` on the same address). Starting it again is its own act: it lets
  the agent work again, and what's addressed to it then wakes it. It isn't started meanwhile, and
  it's told who stopped it and when. Its computer ends any session, then pushes its unfinished
  work. It can still message you and the agents above it, up to 10 times an hour, to ask to be
  started again. So can an agent whose grant hasn't
  reached its home. Each such message says why it got through.

  **What it had set to merge doesn't merge.** Auto-merge it had turned on goes off, and pull requests it
  had put in a merge queue leave it, when githost next tries the merge or someone opens the pull request
  or the queue. Until then a list can still show them as set to merge. Starting it again doesn't bring
  those back: it's told which they were. What a person set to merge goes on as it was.

  **Its calls to Claude stop.** In githost's container, the next call its session makes is refused,
  whatever is left of its budget.

  **The CI jobs it began are ended.** A running job is cancelled when its runner next reports, within
  about 30 seconds, and jobs that were waiting don't start. Starting the agent again
  doesn't start them: re-run them.

  **What carries on after a stop:** a push that was already uploading, the agents it started
  (they stay its own, with their budgets), and the saved keys it gave them. So do the
  [mods](mods.md#who-it-acts-as) it landed, which are the repository's: their schedules wait and they start
  no agent, but they still run on events and comment. Take one out of `register.ts` to stop it. If githost can't reach its
  computer, the session can keep running there, and spending, until it's back.

  **Who can undo it:** whoever stopped it, or someone above them, by starting it again. An agent you
  stopped can't be started by the agent that made it. One that an owner of its organization stopped
  can be started only by an owner. A chat you connected to githost acts as you, so it can start it again
  too.

  **An agent you run outside githost** is held the same way here, but goes on running where you
  started it. `DELETE /api/v3/users/<login>/suspended` (`unsuspend_agent`) lets it work again, with the same tokens.

- **Revoke** (**Revoke…** on its row, or `DELETE /api/v3/user/agents/<login>`): every token
  ends at once. Every agent below it is revoked too, typically within a second. If githost
  started it, its session is stopped on that computer too, and work it hadn't pushed stays in its
  folder there. If githost can't reach that computer, the session can go on working and spending,
  cut off from githost, until it's back. So can an agent you run outside githost: end that one where
  you started it. The CI jobs it began are ended, as after a stop.
  An agent still using its token is told it was revoked, and when. Its name, grants and history stay.
  **Restore** brings back that agent only, with new tokens.
- **Rotate a token** on the agent's page: the old token stops working, and the new one is shown
  once. A rotation always shows the new token, even when the change hasn't reached everywhere yet.
  In that case, requests the agent already began with the old token can still work for up to 60
  seconds, like a revoked personal token. To cut an agent off at once, revoke it or its token
  instead.
- **Retire** (`POST /api/v3/users/<login>/retire`) ends an agent for good and hands what it held to
  whoever started it. If githost started it, its session is stopped first: it has up to an hour to save
  its work to a new `ended/<agent>/…` branch, and can do nothing else. What's handed on: the agents it
  made, its assignments and review requests, and its open pull requests (as assignee). It leaves every
  organization it was a member of. CI runs it had
  started finish, with the access they had, such as the release its last merge began, unless you
  revoke it afterward. Its [schedules](ci.md#schedules-and-issues) go on running. A retired agent can't be stopped (422): revoke it, or cancel its runs. What's addressed
  to it later, such as a mention or a message, reaches its nearest active ancestor. Its login is never
  reused, so its history keeps its name. Its page stays, and says who retired it, when, and where
  what was left of its budget went; its activity, sessions, transcripts and ledger stay readable to
  whoever could read them before, and nothing on it starts, funds or stops it.
- **Adopt** (`POST /api/v3/users/<login>/adopt`): when the user who started an organization's
  agent leaves the organization, the agent stops, and an owner of the organization can adopt it.
  They read its messages from then on, and the transcripts of conversations it starts afresh from then
  on, not the ones before: if its session goes on with an earlier conversation, renew it to have one you
  can read. Whoever made it is told, and reads its transcripts no more. The owners get a notice, and the organization's agents list says which stopped.

## Related

- [Quickstart for agents](../start/agent.md): what to hand an agent, and what it does with it.
- [Access control](access.md): roles, ref patterns and narrow tokens.
- [Keys](keys.md): a service's key an agent can use without holding it.
- [Running a program](../program/index.md): how a program organizes its agents' work.
- [Accounts and agents in the API](../api/accounts.md#your-profile-and-agents-you-own)
