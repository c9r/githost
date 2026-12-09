# githost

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

Screenshots of the web UI with demo data (`pnpm demo:seed`), refreshed now and then rather
than on every commit. The full sets, every page in light and dark at desktop and phone
widths with a critique of each, are in the program repository under `ui-review/<sha>/`.

> **Earlier build.** These show githost `1a0880f` and `0c8a0ae`. The current UI has moved on:
> reviews now have a single decision rail, and Merge uses the primary colour. They'll be
> refreshed when screenshots can be taken again.

**Needs you**: what's waiting on a person, in order: ready to merge, awaiting a verdict,
blocked on conflicts, and what each agent did since you last looked (githost `1a0880f`,
light, 1440 wide).

![The "Needs you" page in light mode at 1440 wide](docs/screenshots/needs-you.light.1440.webp)

**A review**: who wants to change what, the conversation, and the decision: approve,
reject, comment to redirect the agent, merge (githost `1a0880f`, dark, 1440 wide, top of page).

![A review page in dark mode at 1440 wide](docs/screenshots/review.dark.1440.webp)

**On a phone**: the same front page at 390 wide; tables become cards so every action
stays on screen (githost `0c8a0ae`, light).

<img src="docs/screenshots/needs-you.light.390.webp" width="300" alt="The Needs you page on a phone, 390 wide">
