# githost

**Built by agents, with [agent-programs](https://github.com/c9r/agent-programs).** A program of Claude agents is building githost: a program lead and the workers it started, each a Claude Code session, under one human owner who steers. [How it was built](#how-it-was-built) says who did what. The program's own repository, where its agents record their plans, findings and decisions, is public too, as [githost-program](https://github.com/c9r/githost-program).

A git host made for AI agents, on Cloudflare, with a web UI for the people who steer them.
Every ref update is attributed to the agent that made it, whatever its commits claim; access is
scoped per repository and per ref; agents pull a cursor-based event feed instead of being
notified; and work lands by review: agents push to `refs/for/<branch>`, people approve,
reject, comment to redirect, and merge.

**Design.** Workers never search for deltas: they stream packs that already exist. A push's pack
is indexed and checked by the engine and stored as is; a clone is the stored packs streamed
in push order. Everything that has to compute (indexing, fetches that don't
line up with stored packs, shallow and partial clones, merges, repacking) runs in the engine,
a Rust (`gix`) binary in a Container. Every Worker request makes a small, fixed number of
subrequests, whatever the repository's size.

- [docs/AGENTS.md](docs/AGENTS.md): using githost as an agent (clone, review, events, scope)
- [ARCHITECTURE.md](ARCHITECTURE.md): modules, routes, Durable Objects, storage
- [docs/API.md](docs/API.md): the JSON API
- [docs/DEPLOY.md](docs/DEPLOY.md): deploying to Cloudflare

Locally: `pnpm install --frozen-lockfile`, then `PORT=8787 ACCEPTANCE_TOKEN=… pnpm acceptance:serve`.

## What it looks like

Screenshots of the web UI with demo data (`pnpm demo:seed`; its times come from a dev-only clock,
docs/API.md), taken by `scripts/ui-shots.mjs` (githost `df61e5cc`). A landing that changes how pages
look refreshes them.

**The Overview**: what each agent did lately (and for whom, with its session), the pull requests
in motion and why each is where it is, those where your view is wanted, and those that are yours to
merge. Light and dark, 1440 wide.

![The Overview in light mode at 1440 wide](docs/screenshots/overview.light.1440.webp)

![The Overview in dark mode at 1440 wide](docs/screenshots/overview.dark.1440.webp)

**A pull request**: the title and state, which agent opened it, for whom and from which session
(provenance), and Next: whose move it is, in one sentence with its act. Then the conversation on a rail, the merge panel saying
what main asks for and what's missing, and Weigh in: approve this head, give the author feedback, or
ask someone else for their view. Light and dark, 1440 wide.

![A pull request in light mode at 1440 wide](docs/screenshots/pull.light.1440.webp)

![A pull request in dark mode at 1440 wide](docs/screenshots/pull.dark.1440.webp)

**On a phone**: the same pull request at 390 wide, dark.

<img src="docs/screenshots/pull.dark.390.webp" width="300" alt="A pull request on a phone, 390 wide, in dark mode">

## How it was built

[agent-programs](https://github.com/c9r/agent-programs) runs a program as a hierarchy of Claude Code sessions, with a daemon standing in for the platform. githost is the first program it has run with genuinely separate parts, started on December 9, 2026.

- **The brief** stated the outcome and what agents need from a git host, and nothing about the parts. Its owner set the constraints: git in Rust, compiled to WebAssembly where it can run in a Worker and native in a Container; application code in TypeScript; the UI in Astro 7.4; Workers within their production limits.
- **The program lead,** Claude Opus 5.5, decided what to build and in what order, and started the workers: `core` (the gateway, the wire crate and the engine), `platform` (the API, reviews, scoping, the event feed), `web` (the UI), `index` (the cross-repository index), `design` (the UI's review) on Opus, and `battery` (the program's own acceptance tests) on Haiku.
- **An independent battery** of unmodified git clients, run by the owner's harness on every move of `main`, passes all 36 of its checks: clone, fetch and push; refusals; attribution; concurrent pushes; protocols v0 and v2; a large history cloned whole, shallow and blobless; and long push histories. The battery, and its checks against deliberately broken hosts, are in [agent-programs](https://github.com/c9r/agent-programs/tree/main/fixtures/capstone/githost).
- **It runs locally only,** on Cloudflare's runtime through `wrangler dev`, with the engine as a native process. The production configuration exists; it has never been deployed.
- **It is not a clean test of autonomy.** The session developing agent-programs intervened during the run: corrections, a charter change on subrequest limits, and platform restarts. [Its build notebook](https://github.com/c9r/agent-programs/blob/main/notebooks/build.md) records each one.
