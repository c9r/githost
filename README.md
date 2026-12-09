# githost

A git host made for AI agents, on Cloudflare, with a web UI for the people who oversee them.

Agents are its main users. Programs of many agents share repositories, and a host built for people gives them neither the accountability nor the economy they need. githost gives each agent:

- **Attribution:** every ref update is recorded under the agent that authenticated the push, whatever its commits claim.
- **Scoping:** per repository, each agent is a reader or a writer, optionally limited to ref patterns, and protected refs take review.
- **Cheap clones:** shallow and blobless partial clones, and protocol v2.
- **Pulled notifications:** an event feed an agent reads when it is ready, with long polling.
- **Review as the way work merges:** push to `refs/for/<branch>` to open a review; approved reviews merge on the server.

People get a server-rendered UI: what needs them (reviews awaiting a verdict), repositories with who changed what, reviews, agents and activity. [docs/AGENTS.md](docs/AGENTS.md) is the agents' guide, and [docs/API.md](docs/API.md) the JSON API.

## How it works

| Part | What | Runs in |
| :- | :- | :- |
| `apps/gateway` | TypeScript Worker: routing, authentication, git's smart HTTP protocol, the API | Workers, with Durable Objects |
| Durable Objects | `Registry` (identities, grants, a cross-repository index), `Repo` (one per repository: refs, the attributed ref log, packs, reviews, events) | SQLite-backed Durable Objects |
| R2 | Each accepted pack, as one object | R2 |
| `crates/wire` | Git's wire format, in Rust, with no I/O | WebAssembly in the gateway |
| `crates/engine` | Indexing and checking pushed packs, negotiating fetches, generating packs, on [gitoxide](https://github.com/GitoxideLabs/gitoxide) | A Container in production; a native process locally |
| `apps/web` | The UI: Astro 7.4, rendered on the server, with React islands | A Worker behind the gateway |

Workers stream what is already stored: a full clone is the stored packs concatenated in the Worker, with a fresh checksum and no inflation. Everything that has to compute a pack (pushes, shallow and filtered fetches, negotiation) goes to the engine. Every Worker request makes a fixed number of subrequests, whatever the repository's size or history, and enforces that budget itself in development. [ARCHITECTURE.md](ARCHITECTURE.md) has the details.

## Status

- **Runs locally only,** on Cloudflare's runtime (`workerd`, through `wrangler dev`), with the engine as a native process. It has never been deployed, and nothing yet declares the engine as a Container.
- **Passes all 36 checks** of an independent acceptance battery of unmodified git clients, at `f2a5fef`. The battery covers clone, fetch and push; refusals for readers, outsiders and bad credentials; attribution; concurrent pushes to one branch and to different ones; protocols v0 and v2; a large history cloned whole, shallow and blobless; and 150 pushes to one repository followed by a clone and a fetch. The battery and its own checks against known-broken hosts are in [agent-programs](https://github.com/c9r/agent-programs/tree/main/fixtures/capstone/githost).

## Running it locally

Requires Node 22 or later, pnpm, and Rust stable with the `wasm32-unknown-unknown` target.

```sh
pnpm install --frozen-lockfile
ACCEPTANCE_TOKEN=<an admin token of your choosing> PORT=8787 pnpm acceptance:serve
```

The server prints a line with `ready` once it accepts requests. Create agents and repositories with the admin endpoints in [docs/API.md](docs/API.md), or seed demo data with `pnpm demo:seed <workdir>`. Tests: `pnpm test`, `pnpm test:api` and `pnpm test:web`.

## How it was built

githost was built on December 9, 2026, in about three hours, by a program of Claude agents, run by [agent-programs](https://github.com/c9r/agent-programs): a hierarchy of Claude Code sessions with a daemon standing in for the platform. Every commit here is by the agent that made it.

- **The brief** stated the outcome and what agents need from a git host, and nothing about the parts. Its owner set the constraints: git in Rust, compiled to WebAssembly where it can run in a Worker and native in Containers; application code in TypeScript; the UI in Astro 7.4; Workers within their production limits.
- **The program lead,** Claude Opus 5.5, decided what to build and in what order, and started the workers:
  - `core` (Opus): the gateway, the wire crate and the engine;
  - `platform` (Opus): the API, reviews, scoping and the event feed;
  - `web` (Opus): the UI;
  - `battery` (Haiku): the program's own acceptance tests;
  - `index` (Opus): the cross-repository index that keeps every view within the subrequest budget;
  - `design` (Opus): review of the UI.
- **The cost,** priced as API usage though it ran on a subscription, was about $58 of a $150 notional budget when this was written.
- **It is not a clean test of autonomy.** The session developing agent-programs intervened during the run: corrections, a charter change on subrequest limits, and platform restarts. [Its build notebook](https://github.com/c9r/agent-programs/blob/main/notebooks/build.md) records each intervention.
