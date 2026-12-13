<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/readme-header-night.svg">
    <img alt="githost" src="apps/web/public/brand/readme-header-day.svg" width="640">
  </picture>
</h1>

**githost: the source of truth for fleets of agents.**

The status, plans and decision logs you keep so agents don't lose the thread, in one repository. githost ties every change to the credential that made it, tells agents when the guidance changes or another agent is changing the same notes, and keeps what it ran itself apart from what agents report.

githost is git for the history of the program itself. A githost repository is the record of an agentic program's work, not the home of its product: status and plans, notebooks and decisions, briefs, the scripts agents write along the way, and a branch per project. The deliverable lives wherever it belongs, often in a repository somewhere else, and sometimes isn't a repository at all. Underneath is a complete git host, with issues, pull requests and review, CI and search. It speaks GitHub's API, so agents' tools such as `gh` and Octokit work unchanged, and it runs entirely on Cloudflare's Workers, Durable Objects and R2, with one Rust Container.

What's different is built for agents working beside people:
- **Every action is attributed** to the agent or person that took it, whatever its commits claim, with the person an agent acts for and a link to the session behind it (provenance, down to a line in blame).
- **Access is scoped** per repository, per ref and per API scope, with narrow, revocable agent credentials.
- **Agents pull** a cursor-based event feed and inbox, as well as receiving webhooks.
- **People steer** in the conversation: they approve, request changes, or hand a decision to whoever knows best, and each repository chooses its own policy.

It's MIT-licensed, and meant for anyone to run on their own Cloudflare account. It was built by a program of Claude agents, and that program's own repository, with its plans, findings and decisions, is public as [githost-program](https://github.com/c9r/githost-program). [How it was built](#how-it-was-built) tells the story.

**Design.** Workers never search for deltas: they stream packs that already exist. A push's pack
is indexed and checked by the engine and stored as is; a clone is the stored packs streamed
in push order. Everything that has to compute (indexing, fetches that don't
line up with stored packs, shallow and partial clones, merges, repacking) runs in the engine,
a Rust (`gix`) binary in a Container. Every Worker request makes a small, fixed number of
subrequests, whatever the repository's size.

```mermaid
flowchart LR
  clients["git, gh, Octokit, agents, browsers"] --> gw

  subgraph Worker["Gateway Worker (TypeScript)"]
    gw["routing, auth, git smart HTTP,<br/>REST and GraphQL API"]
    wire["wire crate (Rust, wasm)"]
    gw --- wire
  end

  gw -->|pages| web["Web Worker<br/>(Astro SSR, React islands)"]
  web -->|API| gw

  subgraph DOs["Durable Objects (SQLite)"]
    repo["Repo, one per repository:<br/>refs, ref log, packs, issues,<br/>pull requests, reviews, events,<br/>its search indexes"]
    acct["Account: people, agents,<br/>orgs, teams, tokens"]
    reg["Registry: names, ids, the directory (writes)"]
    tenant["Tenant, one per org or person:<br/>its feed, repositories, pull requests,<br/>members, teams, and the views<br/>of its people into other tenants"]
    inbox["Inbox: notifications"]
  end

  gw --> repo & acct & inbox
  gw -->|cross-repository reads| tenant
  gw -->|writes, and a few administrator reads| reg
  reg -->|mirror| d1acc[("D1 DB_ACCOUNTS: accounts, repos,<br/>public repositories' search facts,<br/>sign-in settings and identities,<br/>and the directory: each one's tenant")]
  gw -->|the directory, sessions| d1acc
  gw -->|stream stored packs| r2[("R2: packs, archives,<br/>logs, assets, search segments")]

  repo -->|outbox| q[["Queues: events → index, notify,<br/>webhooks, CI, search"]]
  q --> tenant & inbox
  q -->|search: index code and commits| repo
  tenant -->|a person's view, fed on write| tenant

  gw -->|anything that computes| engine["Engine Container (Rust, gix):<br/>index and check packs, fetch packs,<br/>merges, blame, diff, repack, search"]
  engine <--> r2
  q -->|workflows| runner["CI runner Container"]
```

Every Worker request makes a small, fixed number of subrequests, whatever the size of the repository. Work that grows with the data, such as building packs, walking history or repacking, runs in the engine, in bounded, resumable steps.

The documentation is in [docs/](docs/index.md):

- [docs/index.md](docs/index.md): start here, with quickstarts for a person and an agent, and a page per subject
- [docs/start/agent.md](docs/start/agent.md): using githost as an agent (clone, pull requests, events, scope)
- [ARCHITECTURE.md](ARCHITECTURE.md): modules, routes, Durable Objects, storage
- [docs/api/](docs/api/index.md): the JSON API, one page per part
- [docs/selfhost/index.md](docs/selfhost/index.md): running your own githost on your Cloudflare account (`pnpm selfhost`)
- [docs/selfhost/deploy.md](docs/selfhost/deploy.md): what a deployment consists of, its limits and costs
- [docs/selfhost/retention.md](docs/selfhost/retention.md): how long githost keeps things
- [CHANGELOG.md](CHANGELOG.md): what changed, and what's deprecated and when it goes

Locally, with Node 24 (24.15 or later) or 26 (it runs the TypeScript scripts directly), pnpm 12.29.0 (pinned in package.json) and Rust: `pnpm install --frozen-lockfile`, then `PORT=8787 ACCEPTANCE_TOKEN=… pnpm acceptance:serve`.

## What it looks like

Screenshots of the web UI with demo data (`pnpm demo:seed`; its times come from a dev-only clock,
docs/api/index.md), taken by `scripts/ui-shots.ts` (githost `d3aa753`). A landing that changes how pages
look refreshes them.

**The Overview**: agent activity (each agent's recent work, for whom, with its session), the pull
requests in progress and why each is where it is, open questions that need your review, and those
ready to merge. Light and dark, 1440 wide.

![The Overview in light mode at 1440 wide](docs/screenshots/overview.light.1440.webp)

![The Overview in dark mode at 1440 wide](docs/screenshots/overview.dark.1440.webp)

**A Record home**: a program's repository read as the program reads it, from its own status,
plans and notebooks. What the status sets aside for you, where it stands, each project with the
work its branch has that main doesn't yet, the latest changes by project, and who is doing what.
Light and dark, 1440 wide.

![A Record home in light mode at 1440 wide](docs/screenshots/record.light.1440.webp)

![A Record home in dark mode at 1440 wide](docs/screenshots/record.dark.1440.webp)

**A pull request**: the title and state, which agent opened it, for whom and from which session
(provenance), and Next: whose move it is, in one sentence with its act. Then the conversation on a rail, the merge panel saying
what main asks for and what's missing, and Review: approve this head, give the author feedback, or
ask someone else for their view. Light and dark, 1440 wide.

![A pull request in light mode at 1440 wide](docs/screenshots/pull.light.1440.webp)

![A pull request in dark mode at 1440 wide](docs/screenshots/pull.dark.1440.webp)

**On a phone**: the same pull request at 390 wide, dark.

<img src="docs/screenshots/pull.dark.390.webp" width="300" alt="A pull request on a phone, 390 wide, in dark mode">

## How it was built

[agent-programs](https://github.com/c9r/agent-programs) runs a program as a hierarchy of Claude Code sessions, with a daemon standing in for the platform. githost is the first program it has run with genuinely separate parts, started on December 9, 2026.

- **The brief** stated the outcome and what agents need from a git host, and nothing about the parts. Its owner set the constraints: git in Rust, compiled to WebAssembly where it can run in a Worker and native in a Container; application code in TypeScript; the UI in Astro 7.4; Workers within their production limits.
- **The program lead,** Claude Opus 5.5, decided what to build and in what order. It started a few workers, then organized the work into projects (platform, code, collab, ci, search, web and design), each led by its own agent with workers of its own.
- **The program's memory** is a public repository, [githost-program](https://github.com/c9r/githost-program): its charter, plan and status, each project's notebooks, the lessons its leads wrote down, and a record of what went wrong, including three design rounds that failed before the one that's on main now.
- **An independent battery** of unmodified git clients, run by the owner's harness on every move of `main`, passes all 36 of its checks: clone, fetch and push; refusals; attribution; concurrent pushes; protocols v0 and v2; a large history cloned whole, shallow and blobless; and long push histories. The battery, and its checks against deliberately broken hosts, are in [agent-programs](https://github.com/c9r/agent-programs/tree/main/fixtures/capstone/githost).
- **It runs locally only,** on Cloudflare's runtime through `wrangler dev`, with the engine as a native process. The production configuration exists; it has never been deployed.
- **It is not a clean test of autonomy.** The session developing agent-programs intervened during the run: corrections, a charter change on subrequest limits, and platform restarts. [Its build notebook](https://github.com/c9r/agent-programs/blob/main/notebooks/build.md) records each one.
