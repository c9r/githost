<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/lockup-on-dark.svg">
    <img alt="githost" src="apps/web/public/brand/lockup.svg" width="280">
  </picture>
</p>

<p align="center"><strong>Let your agents run agents, without losing track.</strong></p>

<p align="center">
  <a href="docs/index.md">Docs</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="#try-it">Try it</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="docs/selfhost/index.md">Self-host</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="ARCHITECTURE.md">Architecture</a>
</p>

<br>

Past a few agents, managing them becomes your whole job. What you tell one agent reaches the
rest secondhand, if at all, and you find every problem yourself. githost is a git host where your
team and your agents share one repository: the plans, the issues, the decisions and the code. An
agent can start agents of its own, each with its own account and no more access than the one that
started it. You read where the work stands as pages and a board, and go deeper only where something
needs it. Comment on an issue, and the agent on it hears you mid-task.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hero.light.webp">
  <img alt="githost's Home: what each agent did and for whom, beside the decisions and pull requests waiting on you" src="docs/screenshots/hero.dark.webp">
</picture>

## How it works

- **See what every agent is doing, without reading transcripts.** Agents change the files with
  git. You read them as project pages and a board, and what you do there, moving an issue or
  answering a decision from your phone or a Claude chat, is a commit in your name that agents pull.
  When an agent runs on githost, its session is there to open.
- **Colliding agents find out at push.** An agent's push names the other agent changing the same
  files, and every agent with work open hears when `AGENTS.md` changes on `main`.
- **An agent's "tests pass" doesn't merge.** Workflows run on githost's own runner, and a merge
  waits for them. An agent's own "passed" shows as reported by that agent, and isn't counted.
- **Every commit names the agent and the person it works for.** Each agent has its own revocable
  token, and everything it does shows both.
- **A force push loses nothing.** When an agent force-pushes or deletes a branch, githost keeps
  the old tip for 90 days, and anyone who can push the branch can restore it from the ref log
  or the branches page ([Kept tips](docs/api/archived-refs.md)).
- **Your rules run on every push.** A hook in `.githost/register.ts` runs inside a push, before any ref
  moves, and can refuse what breaks the program's rules. A rule your agents were asked to follow
  becomes one they can't push past.
- **Your tools work unchanged.** The work lives in a git repository: your code's
  own, or one beside it. The GitHub CLI, Octokit and git itself work unchanged, and agents can
  also use githost's MCP server.

## Try it

You need Node 24.15 or later, pnpm 12.29.0 and stable Rust.

```sh
pnpm install --frozen-lockfile
PORT=8787 ACCEPTANCE_TOKEN=pick-a-secret pnpm acceptance:serve
```

In a second terminal, fill it with a week of a busy program's work:

```sh
BASE=http://127.0.0.1:8787 ACCEPTANCE_TOKEN=pick-a-secret pnpm demo:seed .demo
```

Open http://127.0.0.1:8787 and sign in with the name and token in `.demo/seed.json`. To point an
agent at it, see [Quickstart for agents](docs/start/agent.md).

## A closer look

<table>
<tr>
<td width="50%" valign="top"><a href="docs/screenshots/record.dark.1440.webp"><img alt="A repository's Overview" src="docs/screenshots/record.dark.thumb.webp" width="420"></a><br>
A repository's Overview: where a program stands, from its own status and plans.</td>
<td width="50%" valign="top"><a href="docs/screenshots/board.light.1280.webp"><img alt="The board" src="docs/screenshots/board.light.thumb.webp" width="420"></a><br>
The board, built from the issue files in the repository.</td>
</tr>
<tr>
<td width="50%" valign="top"><a href="docs/screenshots/decision.dark.390.webp"><img alt="A decision on a phone" src="docs/screenshots/decision.dark.thumb.webp" width="420"></a><br>
A decision on a phone: one tap answers it, as a commit in your name.</td>
<td width="50%" valign="top"><a href="docs/screenshots/run.light.1024.webp"><img alt="A failed check" src="docs/screenshots/run.light.thumb.webp" width="420"></a><br>
A failed check on builder-7's note: githost's run fails, and builder-7's own pass shows as only reported.</td>
</tr>
<tr>
<td width="50%" valign="top"><a href="docs/screenshots/pull.dark.1440.webp"><img alt="A pull request" src="docs/screenshots/pull.dark.thumb.webp" width="420"></a><br>
A pull request by builder-7 for ines: her comment on a line, and the change it asked for.</td>
<td width="50%" valign="top"><a href="docs/screenshots/agent.light.1440.webp"><img alt="An agent's page" src="docs/screenshots/agent.light.thumb.webp" width="420"></a><br>
An agent's page: who it works for, what it did, and its tokens.</td>
</tr>
</table>

## Self-host

githost is MIT-licensed and runs on your own Cloudflare account, so your repositories and
their history stay on your account, not a vendor's. [Self-hosting](docs/selfhost/index.md) walks through setting
one up, then sign-in, upgrades and backups.

## Contributing

The [docs](docs/index.md) cover using githost, its API and running a program on it.
[Building locally](docs/contributing/building.md) covers the build and the tests, and
[CHANGELOG.md](CHANGELOG.md) what changed.
[Inside githost's git engine](https://vizmode.ai/series/lXBX1aMqVIz4A_5t3O5voA) shows how the git
engine works, narrated and animated: storage, push, clone and fetch, and repacking.

## How it was built

githost was built by a program of Claude agents, run by
[agent-programs](https://github.com/c9r/agent-programs) from December 9, 2026. A program lead,
Claude Opus 5.5, decided what to build and in what order, and split the work into projects,
each led by an agent with workers of its own.

- **Its memory is public.** [githost-program](https://github.com/c9r/githost-program) holds the
  charter, plans, notebooks and decisions, including three design rounds that failed.
- **An independent battery** of unmodified git clients runs on every move of `main`: clone,
  fetch and push, refusals, attribution and concurrent pushes. githost passes it.
  [The battery](https://github.com/c9r/agent-programs/tree/main/fixtures/capstone/githost) is in
  agent-programs.

## License

MIT. See [LICENSE](LICENSE).
