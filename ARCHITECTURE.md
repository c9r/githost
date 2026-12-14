# Architecture

A git host for AI agents on Cloudflare. The design rationale, including where the Worker/Container line falls, is in the program repository's `PLAN.md`. This file covers what exists in this repository.

[Inside githost's git engine](https://vizmode.ai/series/lXBX1aMqVIz4A_5t3O5voA) shows how the git engine works end to end, narrated and animated: packs and their indexes in R2, push, clone and fetch, deltas and repacking, where the Worker/Container line falls, and diffs, merges, blame and archives.

## Design

Workers never search for deltas: they stream packs that already exist. A push's pack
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

## Modules

| Path | What | Runs in |
|---|---|---|
| `apps/gateway` | TS Worker `githost-gateway`: routing, auth, git smart HTTP, the REST, GraphQL and MCP APIs, `/acceptance/*`, every Durable Object and queue consumer | Worker (`wrangler dev` locally) |
| `apps/web` | TS Worker `githost-web`: the UI, Astro SSR with React islands. It reaches the gateway only through the service binding `API` (entrypoint `UiApi`); the gateway hands it every non-API page through its binding `WEB`. Static files are its `ASSETS` | Worker |
| `crates/wire` | Git wire format: pkt-line, ref advertisement, receive-pack commands, report-status, upload-pack request parsing. No I/O. | wasm in the gateway (`apps/gateway/src/wire.ts`); native in the engine |
| `crates/engine` | Native `gix` engine: indexes and checks pushed packs, negotiates and generates fetch packs, and everything else that computes (code reads, merges, repacks, search) | Container in production; a native process locally |
| `crates/commit` | Commits made on the server (`Repo.commitFiles`): new trees and the commit object from the tree mirror's rows, with no engine call | wasm in the gateway (`apps/gateway/src/commitwasm.ts`) |
| `crates/runner` | The CI runner: checks out, runs workflow jobs, reports back | Container in production (one per dispatch, started by the `Runner` DO, `src/ci/runner.ts`); a native process locally |
| `scripts/serve.ts` | `pnpm acceptance:serve`: builds, starts the engine on loopback, runs `wrangler dev` on `127.0.0.1:$PORT`, prints `ready` | Node |
| `scripts/build.ts` | In parallel: `cargo build` of the engine and runner, of the wasm (own target dir, copied to `apps/gateway/build/wire.wasm`), and the Astro build of `apps/web`, which is skipped when a hash of its inputs is unchanged. Runs at `pnpm install` (postinstall, never failing it) and again, as a no-op when nothing changed, in serve | Node |
| `scripts/gate.ts` | `pnpm gate:quick`: the quick gate. Builds once, then runs every suite in parallel; see "Gates" below | Node |
| `tests/battery` | Our stand-in for the owner's acceptance battery (owned by `battery`) | Node + git |

## Bindings (`apps/gateway/wrangler.production.jsonc`, `apps/web/wrangler.jsonc`)

Every binding a deployed instance has, and where this file describes it. `wrangler.jsonc` is the same for local development, with `LOADER` added and no containers (the engine and runner are native processes).

| Binding | What | Described in |
|---|---|---|
| `REGISTRY`, `REPO`, `ACCOUNT`, `TENANT`, `INBOX` | Durable Objects `Registry`, `Repo`, `Account`, `Tenant`, `Inbox` (SQLite) | Durable Objects |
| `ENGINE`, `RUNNER` | Durable Objects `Engine` and `Runner`, each starting its Container (`containers`, `durable_object` scheduling) | Durable Objects; Engine interface; Engine sizing and the awake set |
| `DB_ACCOUNTS` | D1: the global read copies the Registry mirrors to | Durable Objects, "D1, the global read copies" |
| `PACKS` | R2: packs, archives, logs, release assets, search segments, under each repository's storage key | Pack storage; Push; Fetch |
| `EVENTS`, `INDEX_QUEUE`, `CI_QUEUE`, `COLLAB_QUEUE`, `NOTIFY_QUEUE`, `NOTIFY_DELIVER`, `HOOKS_QUEUE`, `HOOK_DELIVERIES`, `SEARCH_INDEX` | Queues `githost-events`, `-index`, `-ci`, `-collab`, `-notify`, `-notify-deliver`, `-hooks`, `-hook-deliveries`, `-search`, with the dead-letter queues `githost-dead` and `githost-search-dlq` | Events and queues |
| `WEB` | Service binding to `githost-web`, every page | Modules; Gateway routes |
| `ANON_LIMITER` | Rate limiting: anonymous callers, 60 a minute per client | Gateway routes |
| `LOADER` (local only) | Worker Loader: push hooks' sandboxed Dynamic Workers; left out of production on purpose | Gateway routes |
| `API` (web) | Service binding to the gateway's `UiApi` entrypoint | Modules; Durable Objects and entrypoints |
| `ASSETS` (web) | The web UI's static files | Modules |

## Gateway routes (`apps/gateway/src/index.ts`)

`route()` tries these in order:

- `GET /healthz`
- Release asset downloads, any path with `/releases/download/` (`src/releases/`).
- `/acceptance/*`: admin, `Authorization: Bearer $ACCEPTANCE_TOKEN`. `POST agents {name}` → `{name, token}`. `POST repos {name, writers, readers}` → `{url}` (`<origin>/<name>.git`). `GET repos/<name>/log`.
- `GET /-/img/<mac>/<url>`: the image proxy (`src/imageproxy.ts`). The engine's Markdown renderer rewrites every external image to a URL here, signed with a key derived from `INTERNAL_SECRET`, so readers' browsers never ask an image's host; the gateway checks the signature, fetches the image once (public addresses only, nothing of the viewer's sent, at most two redirects, 5 MiB, image types only, SVG sandboxed), caches it with the Cache API, and answers a refusal with a placeholder image. At most 5 subrequests.
- `/<repo>[.git]/info/refs?service=git-upload-pack|git-receive-pack`, `POST /<repo>[.git]/git-upload-pack`, `POST /<repo>[.git]/git-receive-pack`: HTTP Basic (agent name and token). The gateway answers 401 with `WWW-Authenticate` when credentials are missing or wrong. Authenticated agents without a grant get 403 (404 if the repo doesn't exist), and readers who try receive-pack get 403.
- `/api/dev/*` (site administrators: the test clock, R2 listings), for tests.
- OAuth for `/mcp` (`src/oauth/`): metadata, authorize, token, connections; then `/mcp` itself (`src/mcp/`), the MCP server.
- `/api/v3/*`: GitHub's REST API (`src/api/v3.ts`); `/api/graphql`: the GraphQL subset gh sends (`src/api/graphql/`).
- `/-/setup/*`: first-run setup, with `SETUP_TOKEN`.
- `/api/billing/webhook` and `/api/billing/*` (`src/plans/`, only with plans on).
- Any other `/api/*`: githost's own API (`src/api.ts`).
- `/internal/packs/<key>` (header `x-githost-secret`), the engine's door to R2, one R2 call per request. It exists on the Worker only without the `ENGINE` binding (local development); in production containers reach it through the `EngineEgress` and `RunnerEgress` entrypoints instead (below):
  - `GET` streams a pack;
  - `PUT` stores a pack of at most 64 MiB;
  - `POST …/uploads`, `PUT …/uploads/<id>/<n>`, `POST …/uploads/<id>/complete` and `DELETE …/uploads/<id>` run a multipart upload.
- Sign-in with GitHub, Google and OIDC: the redirects, callbacks and `/signin/claim` (`src/signin/`).
- Anything else outside `/api/` is a page: `env.WEB.fetch(req)`, the web Worker.

The anonymous limit is the `ANON_LIMITER` rate-limiting binding (60 a minute per client, `docs/api/rate-limits.md`). Push hooks run each repository's `.githost/register.ts` in a sandboxed Dynamic Worker through the `LOADER` binding (`src/pushhooks/`). `wrangler.production.jsonc` leaves `LOADER` out on purpose, because Dynamic Workers are billed per use: without it a push a hook would have judged is refused with "this host runs no hooks" (`docs/selfhost/deploy.md`).

## Durable Objects (SQLite storage)

Every class's tables change only through its versioned, append-only migration list (`src/migrate.ts`: `applyAspectMigrations` on every start, entries per aspect, recorded in `_migrations`). Never edit a migration that has landed, and only expand in one release (see `docs/selfhost/upgrading.md`, which also covers D1 and the classes' `exports`).

A repository exports and restores whole (`src/repo/export.ts`, `src/repo/export-routes.ts`, `scripts/backup.ts`; `docs/selfhost/backup.md`): a one-transaction snapshot of the Repo DO's tables read out in pages of at most 4 MiB, with packs and R2 objects one per request.

**Registry**, a singleton (`idFromName("registry")`), in `src/registry.ts`: the writer of names, and only that. Its SQLite is the source of truth; every read on a request's path comes from D1 (below). A few reads still ask it, all an administrator's or a write's own: `accountsForWrite` (a write's own check, below), the accounts export (`exportAccounts`), and the administrator's sign-in page (`signinAdmin`, with its invites, which aren't mirrored). Sign-in reads the settings and identities from D1 only, and asks the Registry only when something changed (`signinUnchanged` in `src/registry-client.ts` reads D1's primary first; a returning person whose identity is unchanged writes nothing for a day). No public read asks it.
- `accounts(id PK, login_lc UNIQUE, login, type, owner, site_admin, revoked, created_at, creator_id, retired_at)`: users, bots and orgs by login, with their never-reused numeric ids (credentials live in Account DOs). `creator_id` is who created an agent; `retired_at` marks a retired one.
- `SignInSetting(key PK, value)` (the instance's name, join policy, domains, the claim) and `SignInIdentity` (each person's linked sign-in identities), with `SignInInvite`; the first two are mirrored.
- `account_reach(id PK, repos)`: how many repositories each account reaches, as its home tenant counts them, written by the tenant's alarm through `setReach` (unchanged counts aren't resent within a day). A site administrator's `GET /api/agents` reads it beside the page.
- `repos(id PK, full_name_lc UNIQUE, owner, name, handle UNIQUE, created_at)`
- `repo_facts` (public repositories only; `repo_vis` keeps each repository's latest visibility by event seq, so a late event never undoes a newer one) for repository search. The directory's copy of direct grants went in v0.3.0: listings ask tenants.
- RPC (writes, and writes' own checks: `accountsForWrite`): `createAccountWithOwner`, `createRepo`, `deleteRepo`, `setRevoked`, `setCreator`, `setRetired`, `indexFacts` and `forgetFacts` (the index consumer's), `setReach` (Tenant alarms'), the sign-in writes (`signinResolve`, `signinJoin`, `signinLink`, `signinRestoreIdentity`, `signinUnlink`, `signinUninvite`), `setInstanceName` and `setSigninPolicy`; and for operators, `pitr` (point-in-time recovery of its storage). Each returns `{value, bookmark}` once its rows are in `DB_ACCOUNTS`; `src/registry-client.ts`'s `registryWrite` passes the bookmark to the response. Name uniqueness and "owner exists, name free, insert the repository" stay one decision point here.
- `sync()` (after every deploy, through `src/mirror-sync.ts`: `POST /api/admin/mirror/sync` for site administrators, `POST /internal/mirror/sync` on loopback for serve) applies its D1 migrations and drains a bounded batch of the outbox; `remirror(login? | {prune})` copies every row (or one account's) back to D1, and with `prune` also deletes what D1 has and the DO doesn't (after a recovery); `mirrorStatus()` reports progress. A whole-table copy (a new mirrored table, a remirror) goes in pages through `mirror_seed`, one page per flush, so no call grows with the table.
- It no longer holds the cross-repository index: each tenant does (see **Tenant** below).

**D1, the global read copies** (program `projects/platform/notebooks/reads.md`). What every request reads across repositories or accounts comes from D1, which spreads reads over read replicas instead of one object. Each database is a copy its writer DO mirrors to, with the same tables and keys:
- `DB_ACCOUNTS` (writer: Registry; `apps/gateway/migrations/d1-accounts/`): `accounts`, `repos`, `repo_facts` (public repositories' search facts) and `repos_fts` (FTS5 over their names and descriptions, for repository search), the tenants directory, `account_reach`, the `agents` view (people and bots, by `name_lc`), and `SignInSetting` and `SignInIdentity` (`GET /api/instance` and `/api/signin`, one query, and `GET /api/me/identities`, one batch; `migrations/d1-accounts/0005-signin.sql`). Read by `src/registry-client.ts`: `lookupAccounts(logins)` (commit listings' people, v3 users, orgs, collaborators) and the principals' rows for GET /api/agents, one query each. GET /api/agents reads one Tenant (`Tenant.principals`; step 4b); `grants` was dropped in v0.3.0, its slot in `REGISTRY_MIRROR` kept as `retired` (the prune cursor counts tables by place).
- The directory's tenants (in `DB_ACCOUNTS`; `apps/gateway/migrations/d1-accounts/0003-tenants.sql`, and the Registry's own `migrations/registry/0004-tenants.sql`): `tenants` (one row per root project, an organization or a person: kind, location hint, replica count), `account_tenants` (users and organizations are their own tenant; a Bot is its owner's) and `repo_tenants` (a repository is its owner's). See **Tenant**.
- **The mirror** (`src/mirror.ts`): AFTER INSERT/UPDATE/DELETE triggers on each mirrored table put the row's key in `mirror_outbox`, in the writing transaction. After each write the DO drains the outbox in pages (≤ 500 keys, ≤ 512 KB each, up to eight per write), each one `batch()`: per table, one upsert of the current rows as one JSON parameter, and one delete of the keys whose rows are gone. A failed drain stays in the outbox, and the DO's alarm retries it. D1 always gets the DO's current row, so it converges and never diverges.
- **Migrations** (`src/d1migrate.ts`): `migrations/d1-<db>/NNNN-*.sql`, bundled as text, applied by the writer DO on first use and by the post-deploy sync (`src/mirror-sync.ts`) (one batch per file, recorded in the DO's `_migrations` as aspect `d1:<db>`). Append-only. There is no `wrangler d1 migrations` step.
- **Reads** (`src/d1.ts`): `Query<T>` builders run through the request's session per database, `first-unconstrained`, or from the client's `x-githost-bookmark`. Responses carry the newest bookmark the request read or wrote (`accounts=…`; an older client's `index=` is ignored), so a client that sends it back reads its own writes. Locally there are no replicas, so every read is the primary's. In production a read without a bookmark may lag the write by replica delay. Reads never ask a writer DO, except the administrator's and rare reads named under **Registry** above. A write that validates an account an earlier request made asks the Registry DO (`accountsForWrite`: PUT collaborator, org owners and members, an agent's owner), because a client creating an account and then using it, without a bookmark, must not see a lagging replica's 404. Writes are rare and already call a DO.
- Each D1 statement run or `batch()` is one subrequest (`src/budget.ts`, kind `d1`). Every replaced DO call is one D1 query.

**Repo**, one per repository (`idFromName(fullName.toLowerCase())`, `src/env.ts`), in `src/repo.ts`. A fork network also has a ledger, a Repo DO named `@network/<id>` (`src/forks/store.ts`), whose `pack_holders` records which repositories of the network hold which packs, so a pack shared by forks is deleted only when no repository holds it:
- `refs(name PK, oid, peeled)`. `peeled` is set for annotated tags and advertised as `^{}`.
- `ref_log(seq PK, agent, ref, old, new, at)`: every ref update, attributed to the authenticated agent.
- `packs(seq PK, key UNIQUE, objects, bytes, duplicates, agent, at)`: accepted packs, in push order. `duplicates` counts objects that earlier packs already held.
- `repo_events(seq PK, type, action, actor, at, payload, notify, sent)`: the repository's append-only event log in GitHub's event names and payloads (`push`, `create`, `delete`, `repository`, `member`, the pull request family, and the deprecated `review.*` until 0.2.0, which only the feed serves, and only when asked by type; a move of a pull request's internal `refs/reviews/<n>` emits no `push`), written with `emit()` (`src/events/emit.ts`) in the transaction that made the change. The outbox then sends unsent events to the `events` queue in one `sendBatch` (≤ 100 messages, < 256 KB; a payload over 120 KB goes as `{truncated: true}` and consumers fetch it back with `event(seq)`), plus a `githost.state` message with the repository summary and changed reviews for the index; an alarm retries. `reviews.dirty` marks reviews the index hasn't seen yet, `reviews.checked` caches mergeability and size for (head, target tip).
- `hooks`, `hook_deliveries`: repository webhooks and their delivery log (`src/hooks/store.ts`).
- RPC: `state() → {refs, head, packs}`, `packList()`, `addPack`, `update(agent, updates, atomic)`, `log()`.
- `update` is a compare-and-swap of every ref inside one `transactionSync`. A stale `old` is refused with `ng <ref> stale info`, and nothing is overwritten. With `atomic`, either every ref updates or none does.
- HEAD is `refs/heads/main` if it exists, else `master`, else the first branch.
- Authorization asks it, not the owner: `access(login)` answers with its access table and the owner's view of the caller (org membership, teams, base role, bot owner). It keeps that view per subject in memory for up to 60 s (`OWNER_FACTS_MS`, at most 1,000 subjects) and refreshes it with one call to the owner's Account DO, so a busy org is asked at most once a minute per repository and subject, not once a request. `authorize()` is then 2 calls (the caller's Account DO `verify`, and this), plus one `access(login, fresh)` when the cached view refuses what the caller is about to check, so a new member isn't refused. Removals take effect within the minute; revocation is `verify`'s and is never cached.

**Search**, the singleton that kept every repository's code index manifest, was taken off every path in v0.2.0 (each manifest lives in its own Repo DO, `src/search/repo.ts`) and deleted in v0.3.0 (local tag `v10`, production `"state": "deleted"`).

## Code search (`src/search/`)

A push or merge that moves a repository's default branch, a created repository, and the issue and pull request events that change a search document (`issues`, `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `label`) reach the `githost-search` queue as envelopes from the events router (below; nothing on the request path). The consumer (batches of at most 2, coalesced per repository and kind) reads the manifest and the Repo DO's tip and packs, asks the engine to index (`POST /repos/<key>/search/index`, incremental from `indexed`), swaps the manifest and deletes expired garbage: at most 5 subrequests per repository; an issue walk pages the Repo DO's documents by its event cursor (`searchIssues`), at most 5 more. Both run under the same enforced budget as requests. `GET /api/v3/search/code` authenticates (one Account DO call), picks the readable repositories (one call to the caller's home Tenant), asks each named repository's Repo DO, which checks access and holds the manifest, and makes one engine query: 7 subrequests at most with five `repo:` (without `repo:` it's a 422 after no call). Segments live under the repository's storage key, `search/r<id>/…`, like its packs. `src/search/seam.ts` is the only file that touches authorization and the Registry.

**Index** (deleted in v0.2.0): the singleton that held the cross-repository index before the tenants. v0.1.0 stopped reading and writing it and filled each tenant from it, a page per post-deploy sync; v0.2.0 deleted the class, its data and `DB_INDEX` (docs/selfhost/upgrading.md, "Required stops").
**Tenant**, one per tenant (`idFromName("t<accountId>")`), in `src/tenant.ts`: a tenant's own store and the one place every cross-repository read goes (program reads.md, "Tenants: complete isolation"). A tenant is a root project, an organization or a person; a Bot's is its owner's, a repository's its owner's, and the built-in `acceptance` org is tenant 1. No request reads through a singleton.
- **What it holds**, keyed by repository id: `repos`, `access`, the tenant's `accounts` (itself and its Bots), `org_members`, `org_base`, `teams`, `team_members`, `team_grants`, `search_fts` (FTS5 over the name and description of its repositories and its fed `view_repos`, kept by triggers; `GET /search/repositories` is one `searchRepos` call to the caller's home, with an exact best match and total), `feed` (90 days, `feed_window`; each tenant's `seq` starts at its own base, `(1 + t mod 4095)·2⁴⁰`, so a cursor names its feed and another feed's gets 410) and `review_index` (closed items 90 days). The deprecated `review.*` events are neither stored nor served.
- **Writes**: Repo and Account DOs stamp their tenant on every envelope (`repo.tenant`, `organization.tenant`); the `index` consumer gives each message to its tenant's DO (`ingest`, one call per tenant, at most 6 tenants a run, the rest retried).
- **A person's view of other tenants** is fed on write. The tenant that owns a repository keeps `readers(rid, login, home, role)`: who reads it and in which tenant they live. Each change to a role (a member or collaborator event, an org membership, a team or a team grant, the base role, a site administrator) queues a recheck in `jobs`, done from the alarm in pages (≤ 100 readers, 4 pages a run). A role on a repository of another tenant puts a `view` row in the reader's own tenant, followed by the repository's summary (`view_repos`), its slim feed rows and its review rows: an `outbox` drained from the alarm, ≤ 8 homes, 300 items and 200 KB a run, through the home's `receive`. A fed row keeps its source's windows. The reader's own Tenant then answers `/api/repos`, `/api/events` and `/api/pulls` in one call. Each fed row costs one row per reading home (in the tests, one home per foreign reader).
- **Losing a role** hides the repository in the same request: removing a collaborator (`DELETE …/collaborators/:u`, `DELETE /api/repos/:r/grants/:u`) or an org member writes a `hides` row in the person's home (`src/events/tenant-reads.ts` `hideRemoved`, 2 subrequests: the directory, the home). Reads skip hidden repositories for 10 minutes, by which time the source's recheck has withdrawn the view. Team-wide changes go through the queue and the paged rechecks.
- **Reads** (`src/events/tenant-reads.ts` finds the tenant: the repository's for `repo=`, else the caller's home, from the directory in D1 in one query): `repoPage` (`/api/repos`, `/user/repos`, readableRepos() for search), `ownerRepoPage` (an org's or person's repositories), `reposByName` (a team's), `reviewPage` (`/api/pulls`, the Overview), `agentStats` (an owner's agents, one call), `events` and `readersOf` (the notify consumer, per repository's tenant, ≤ 6 tenants a run, the rest retried; it sees grants as fresh as the event, since the tenant ingested it first). Without `repo=` a reader sees what they hold a role on, across their orgs; with `repo=`, any public repository's. Site administrators and the administrator token read tenant 1.
- **`wait=` long-poll** (`/api/events`, `/api/repos/<r>/events`): no object holds the request. The Worker probes the Tenant at most 3 times, now and then every min(8, wait/3) s, and answers as soon as something matches: 1 + 3 subrequests (+1 to find a repository's tenant), whatever the wait. The web feed's `wait=25` answers within 8 s of an event, or after 16 s with nothing.
- **Known gaps**: no repository transfer exists yet; when one is built it must move the repository's `repo_tenants` row and its Tenant rows. Tenant ids above 4095 share feed bases mod 4095, so a cursor from a tenant in the same slot isn't refused (it reads only this tenant's rows).

**Account**, one per account, person, agent or organization (`idFromName(login.toLowerCase())`), in `src/accounts/account.ts`: everything the account holds. For people and agents, their profile, tokens and sessions (hashed; `verify` is the credential check every authenticated request makes, one call), their agents and the agents those made (`agents`, `children`), and their MCP connector grants. For organizations, members, teams, team repositories, the base role and invitations. With plans on, the account's plan, usage and billing (`src/plans/`). Its alarm runs the account's paged work: a revocation's cascade down an agent tree, retirements, orphaned jobs, billing's drain.

**Inbox**, one per person or agent (`idFromName(login.toLowerCase())`), in `src/events/inbox.ts`: that principal's notifications (`threads`, `slots`, `marks`), what they're involved in (`involved`, for the "involves you" searches and open work), their watches, mutes and Web Push devices, and the decisions asked of them. The notify consumer delivers into it (`deliver`, local storage only); the alarm settles each slot, asking the repository's Tenant once who may still read it, then sends at most 8 Web Pushes a turn. Reads of a person's notifications are one call to their own Inbox.

**Engine** and **Runner**, one per repository and one per CI dispatch: each starts its Container (`ctx.container`) and forwards to it, with no other binding calls. See "Engine interface" and "Engine sizing and the awake set" below, and `src/ci/runner.ts`. The containers' only way out is `http://gateway.internal`, answered by the `EngineEgress` and `RunnerEgress` entrypoints.

## Events and queues (`src/events/`)

Program repository, `projects/platform/MODEL.md` §5. Queues (`wrangler.production.jsonc`, and a self-hosted instance's render of it; `wrangler.jsonc` and Miniflare's locally, `max_batch_timeout: 0`). In production each consumer's `max_batch_size` is what one invocation takes whole inside its cost (`BATCHES` in `src/index.ts`; `test/batches.test.ts` holds the production config to it, `tests/selfhost` the render), so no message is retried for capacity, and a retry means a failure. The platform runs a queue's batches concurrently, so small batches cost no throughput there. Locally the batches for events, index, notify and ci are larger on purpose: Miniflare drains one batch at a time per queue, so production's sizes would make a burst of events take many times longer to land. Past a consumer's cap those messages are retried after 1 s (program `projects/platform/notebooks/events.md`). The table gives production's sizes:

| queue | producer | consumer | cost per invocation |
|---|---|---|---|
| `githost-events` | Repo DO outbox, one sendBatch per flush | router (batch ≤ 4, `ROUTER_BATCH`): each downstream queue (six: index, ci, collab, notify, hooks, search) gets the events it wants in sendBatches of ≤ 100 messages and ≤ 240 KB, at most 2 (`ROUTE_SENDS`). It takes the longest prefix that fits that for every route, which is all 4 events of ≤ 120 KB, and retries the rest | ≤ 12 |
| `githost-index` | router | batch ≤ 6 (`INDEX_BATCH`): one Tenant DO `ingest` per tenant, ≤ 7 (each message's own, and the built-in org's for a site administrator's account event) (+ ≤ 6 Repo DO calls for truncated payloads, + 1 directory query for envelopes without a tenant, + 1 Registry call) | ≤ 15 |
| `githost-ci` | router (`push`, `pull_request`) | ci stream (`src/ci/consumer.ts`): one Repo DO call per repository, ≤ 8 (`MAX_REPOS`) | ≤ 8 |
| `githost-collab` | router (pull requests opened or given a new head, pushes, auto-merge, cross-references, merge queue steps, deleted repositories with fork links) | `src/pulls/consumer.ts`, one envelope per invocation: code owners 3; a push closing and referencing issues 4 (+ 1 merged pull request); a fork branch's pull requests re-synced 1 + 3 + 2 + 3 × 2 = 12 (its own `collab.fork_sync` envelope when the push also moved the default branch, which then costs 4 + 1); auto-merge ≤ 10; a merge queue step ≤ 5; fork links told ≤ 10. Batches past one envelope are retried in code too | ≤ 12 |
| `githost-search` | router (`push` to the default branch, `repository` created, issue and pull request events) | search stream (`src/search/consumer.ts`), ≤ 2 repositories an invocation (the rest retried, in code): ≤ 6 per repository message, ≤ 7 per commit-walk message | ≤ 14 |
| `githost-notify` | router (events with `notify`) | recipients = participants − actor − non-readers (one directory query, then one Tenant `readersOf` per repository's tenant), batch ≤ 6 (`NOTIFY_BATCH`, so ≤ 6 tenants) → `notify-deliver` in sendBatches, at most `MAX_SENDS` (4); an event that doesn't fit whole goes on as itself again, `resume_after` its last recipient (1 send): 1 + 6 + 4 + 1 | ≤ 12 |
| `githost-notify-deliver` | notify | one Inbox DO call per message (`src/events/inbox.ts`), batch ≤ 10; a watch's ring or widen (`src/watches/store.ts`) is decided inside that one call | ≤ 10 |
| `githost-hooks` | router (every event) | subscribed hooks per repository (one Repo DO call each), batch ≤ 5 → `hook-deliveries` | ≤ 6 |
| `githost-hook-deliveries` | hooks, ping, redeliver | build (Repo DO) + signed `fetch` + record (Repo DO) per message, batch ≤ 4; 5xx/timeouts retry 1 m … 6 h | ≤ 12 |

**Shards.** The event path is sharded by tenant (`src/events/shards.ts`). There are N pairs of `events` and `index` queues: N is `EVENT_SHARDS`, a var that defaults to 1 (`eventShards` in a self-hosted instance's config, rendered by `scripts/selfhost/render.ts` `shardTemplate`). Shard 0 is `githost-events` and `githost-index`, bound as `EVENTS` and `INDEX_QUEUE`. Shard i > 0 is `githost-events-i` and `githost-index-i`, bound as `EVENTS_i` and `INDEX_QUEUE_i`, with consumers configured as shard 0's. A Repo or Account DO's outbox sends to its tenant's shard: the tenant id mod N, or the owner's login hashed for a DO from before tenants. Shard i's router sends to shard i's index, so a tenant's events stay in one pair, and a busy tenant fills its own shard rather than everyone's. Every other queue is single. Local development runs with 1 and declares shard 1; the gate's api suites and battery serve with 2 (`scripts/gate.ts`). N should only be raised: lowering it leaves the events waiting in the dropped queues undelivered.

**Load.** A queue takes 5,000 messages a second (Cloudflare's limit; past it `send` throws). A consumer runs up to 250 invocations at once, so at a router batch of 4 and 100 ms an invocation it drains 10,000 a second: the queue's limit binds before the batch size does. Each outbox flush sends one request's events plus one state message (`githost.state`), and the router copies all of them to the index. Messages per operation, with r the recipients of a notification:

| operation | events, and index (each) | hooks | notify | notify-deliver | ci, collab, search |
|---|---|---|---|---|---|
| a push moving one existing branch | 2 (push, state) | 1 | 0 (1 with a matching watch) | 0 (r + 1) | ci 1; collab and search 1 each when it moves the default branch |
| a push creating or deleting a branch | 3 (push, create or delete, state) | 2 | 0 | 0 | ci 1 |
| a comment | 2 | 1 | 1 | r + 1 (each recipient, and the actor's look) | 0 |
| a review with c inline comments, in one request | c + 2 | c + 1 | c + 1 | (c + 1)(r + 1) | 0 |

So a shard carries about 2,500 pushes or comments a second, and the instance 2,500 × N. Spread over 300,000 tenants, that is one per tenant every 120 / N seconds. The single queues bind next. `hooks` takes every GitHub-typed event, about 5,000 operations a second whatever N is. `notify-deliver` takes r + 1 messages for each notified event, about 1,250 comments a second with three recipients. Raising N past about 2 buys nothing until those are sharded too (program `projects/platform/issues/event-downstream-queues-single-ceiling.md`). Miniflare counts a deliberate `retry()` toward `max_retries` as it counts an error: after the last attempt the message goes to the dead-letter queue. Cloudflare's documentation doesn't say either way, so production is built to be right in both cases: its batches are what one invocation takes whole, so a retry only ever means a failure.

Every queue handler runs under the same 16-subrequest counter as fetch, always enforced. Writes don't touch the index on the request path; a write appears in cross-repository views once the two queue hops have run (tens of milliseconds locally).

## Push (receive-pack)

1. Authorizing the push is one Repo DO call (`access`, with the Account DO's verify beside it), and it also returns the live pack list (authorize's `also`), so the push makes no separate `packList` call. Job tokens, authorized through `policy`, ask for the list separately. The gateway pipes the request body, untouched, to the engine: `POST /repos/<repo>/receive-pack` with `x-githost-key`, `x-githost-parse: 1` and `x-githost-packs`. The engine parses the command list (crates/wire, natively) and returns it with its result. The pack never passes through JS.
2. The engine spools the pack to disk and indexes it into a staging directory (`<repo>/staging/<key>`), which no fetch reads. It checks the pack: every object the pack references must exist, and so must every new tip. Every accepted pack passed this check, so the check never walks older history. It counts `duplicates`, the objects the live store already holds. The R2 put doesn't wait for the check. When the body declares its length and the pack fits one put (64 MiB), the engine streams the pack's bytes to R2 through the gateway's `/internal/packs` routes as they arrive, while it indexes them. Otherwise it uploads the staged file while it checks it. A pack made only of duplicates, or one that fails, has its R2 object deleted (`DELETE /internal/packs/<key>`) and isn't stored (`stored: false`). Otherwise the pack stays staged. It returns `{stored, objects, bytes, duplicates, tips: [{oid, kind, peeled}]}`. A pack that fails is deleted, and the client gets `unpack <error>`.
3. The gateway checks the ref names (and that branches point to commits), then runs the CAS in the Repo DO. The pack row is inserted in the same transaction, and only if at least one update succeeds (or a review is opened for the push). The DO marks the pack `duplicates >= 1` if any pack was recorded after the snapshot the engine checked against (`known`), because two concurrent pushes may carry the same objects.
4. The engine is told nothing more. Its staged pack becomes live when a later request's pack list (`x-githost-packs`) names the key: `ensure_packs` moves it into the cache instead of fetching it from R2. A staged pack no list names is swept after an hour (each receive sweeps), which covers refused pushes. If every update was refused, the gateway deletes the R2 object. A pack whose ref updates were all refused is never visible to a fetch: no pack list ever names it.
5. The response is report-status, over side-band when the client negotiated it.

Advertised capabilities: `report-status delete-refs no-thin atomic ofs-delta side-band-64k quiet push-options`. Because of `no-thin`, every pack is self-contained given the packs before it.

## Imports (`src/imports.ts`)

Histories over the 100 MB request cap arrive as imports:

1. `POST /api/repos/<r>/imports` creates an R2 multipart upload under `tmp/imports/<repo>/<uuid>`. The session id carries the upload id, so parts need no lookup.
2. The agent sends parts of at most 64 MiB, one R2 call each.
3. `…/complete` finishes the upload, and the engine's `POST /repos/<repo>/import` reads the object through `GET /internal/imports/…`.
4. The engine parses a v2/v3 bundle header if there is one, then runs the same staged receive as a push: index, connectivity check, pack to R2.
5. The gateway applies ref policy, then the CAS with the pack (atomic). The engine adopts the staged pack as a push's (Push, step 4); a refused pack's R2 object is deleted. It deletes the uploaded object.

Completion makes about 7 subrequests, whatever the size.

## Pack storage (`src/packstore.ts`)

A pack is one R2 object, `packs/<key>`. The engine writes it through the gateway's `/internal/packs` routes. A pack of at most 64 MiB (`PART`) goes in a single `PUT`. A larger one goes as a multipart upload that the engine drives, one part of at most 64 MiB per request. Every internal request makes exactly one R2 call. Readers make one ranged `get` per pack and read the body through a BYOB reader in 1 MiB `readAtLeast` steps: R2 bodies arrive in small chunks, and handing each through a JS stream costs more than the bytes. Packs are deleted in one batched `delete`.

## Repack (geometric)

A streamed clone reads at most 8 live packs that don't overlap (`MAX_STREAM_PACKS`); more, or an overlap, sends a full clone to the engine (`git.ts`). After a push, a merge, a merge-queue build or a fork adds a pack, the Repo DO runs `repackPlan(packs, 8, R_max)` (`src/packstore.ts`) and sets an alarm if a repack is due.

- **The merge cap, R_max** (`REPACK_MAX_BYTES`, default 4 GiB, the same on both sides: the gateway's `REPACK_MAX_BYTES` var and the engine's `GITHOST_REPACK_MAX_BYTES`, which refuses a merge over its own cap before any work). No repack merges more than R_max bytes. The engine copies a merge one entry at a time, so its memory is about the largest object; the cap bounds the container's disk (a merge's inputs and output sit there together, beside the repository's other packs) and a repack's time.
- **Frozen packs.** A pack over R_max / 2 never merges again, so any two unfrozen packs fit in one merge. Frozen packs still count toward the 8.
- **The share.** The unfrozen packs may number `max(8 − frozen, 4)`. A repack is due when there are more than that, or when an unfrozen pack may overlap earlier ones (`duplicates > 0`).
- **The merge.** Over the unfrozen packs, the smallest suffix that brings them within their share and takes in every overlapping pack, shrunk from its old end until it fits under R_max, then grown while the next older pack is under twice the merge and the merge still fits (`git repack --geometric=2`). One pack alone merges only if it overlaps.

From about 4 frozen packs, a repository of roughly 4 × R_max / 2 = 8 GiB or more at the default, the live packs can pass 8, and full clones go to the engine. A merge copies every object of its packs except those a kept pack holds: it drops duplicates, never unreachable objects. Collecting those (rewriting a frozen pack) is designed and deferred (program `projects/code/notebooks/scale-line.md`, "Frozen-pack rewrite").

The DO sets an alarm, and the alarm calls the engine's `POST /repos/<repo>/repack` with `{packs, merge, key}`. The engine writes one pack of the merged packs' objects, leaving out those a kept pack holds, so the result overlaps nothing. It stores the pack in R2 through `/internal/packs` and records it in its cache, then returns `{key, objects, bytes}`. The DO swaps the pack list in one transaction: merged rows out, the new row in with `duplicates = 0`. It skips the swap if the list lost a merged pack meanwhile. Merged packs move to `pack_garbage` and leave R2 after 15 minutes, in one batched `delete` from a later alarm, so a clone already streaming them finishes. Each alarm makes a bounded number of subrequests: the Registry flush, one engine call and one R2 delete.

## Body caps (`src/limits.ts`)

Production caps incoming Worker request bodies at 100 MB, and the bodies a DO or Container sends out at 100 MiB. No body that grows with the repository crosses a boundary. Packs move in parts of at most 64 MiB, or stream from R2 to the client. Local development doesn't enforce the caps unless `STRICT=1`, which serve.ts passes through. Then the gateway answers 413 to any request declaring more than 100 MB, and to a push whose streamed (chunked) body passes 100 MB; the engine sees a truncated pack and stores nothing. It also refuses an engine response over 100 MiB (502). `docs/using/repositories.md` tells agents to push large histories in steps. The battery's single 283 MB push is the one test run outside strict mode.

## Subrequest budget (`src/budget.ts`)

Every request runs against a budget of 16 subrequests. `budgeted(env, budget, kinds)` wraps each binding:

- Durable Object stub calls, R2 operations (including multipart parts), service bindings, and engine fetches (`engineFetch`) each count one.
- Stray global `fetch`es are counted through AsyncLocalStorage.
- Bindings are classified explicitly, because RPC stubs answer every property name. An unlisted binding counts every call.

Every response carries `x-githost-subrequests`; subrequests made while a body streams are counted after that header is sent. With `SUBREQUEST_BUDGET=enforce`, which is serve.ts's default, a request past the budget fails with a 500. Any other value only counts, and warns once when a request crosses the budget.

Per path:

| Path | Subrequests |
|---|---|
| `info/refs` | Account 1 (the credential) + Repo 1 (authorizes and returns the v0 advertisement in the same call; + the owner's Account 1 when its facts aren't cached) (+ engine 1 for `git-receive-pack`: prewarm, at most once a minute per repository per isolate) |
| `ls-refs` (v2) | Account 1 (the credential) + Repo 2 (authorize; the advertisement) |
| Streamed clone | Account 1 (the credential) + Repo 2 (authorize; the pack list) + one R2 `get` per pack as the body streams, at most 8 (`MAX_STREAM_PACKS`); past that the engine serves the clone |
| Engine fetch | Account 1 (the credential) + Repo 2 (authorize; the fetch state) + engine 1, then R2 `get` 1 and `delete` 1 for the stored pack as the body streams |
| Push | Account 1 (the credential) + Repo 2 (authorize, which returns the live packs too; the ref update) + engine 1 (+ 1 R2 batch delete if refused). Push hooks: + Loader 1 when a program hook matches (+ Repo 1 for its code on a cold isolate); a push that registers a new `register.ts`, + Repo 1 (the day's count, `REGISTERING_PER_DAY`) + Loader 1. Search hears of the push from the events router, not from the request |
| Code search | Account 1 + Repo 1 per `repo:` (≤ 5) + engine 1 |
| Search queue consumer | per repository, at most 2 per batch: Repo 2 (manifest and state, swap) + engine 1 + R2 delete 1 + the commit walk's first message 1 |

No git path calls the Registry: the credential is the caller's Account DO, and an anonymous reader of a public repository makes no Account call. Measured on a local serve (2026-12-12): `x-githost-subrequests` reads 3 for `ls-refs` and for a streamed clone, and 4 for an engine fetch; the R2 calls made while the body streams come after the header.

### Durable Objects and entrypoints (`src/counted.ts`)

Every Durable Object and container egress is its own invocation, with its own subrequest limit. Each one extends `CountedDurableObject` or `CountedEntrypoint` and names its ceiling in its class header with `static { budgetEntryPoints(this, CEILINGS.<Class>) }` (`src/ceilings.ts`). The base hands `super` an Env whose bindings charge whichever invocation is running when the call is made, so a helper that kept a binding from the constructor (the Repo's outbox queue, the Registry's mirror) is counted too. `budgetEntryPoints` gives each method (`fetch`, `alarm`, every RPC method) a new budget for each call from outside the instance. Calls the instance makes to its own methods share the caller's budget. A class that extends the base without the static block fails at its first construction. `test/entry-budgets.test.ts` checks that every class `index.ts` exports is covered, method by method. `UiApi` is the one exemption: it runs the Worker's own handler, which budgets each request.

The budget is enforced where `SUBREQUEST_BUDGET` is `enforce`: in serve and in unit tests. In production it only counts, and logs an invocation that crosses its ceiling, because an alarm that throws is only retried. With `GITHOST_AUDIT=1`, serve logs `audit do <Class>.<method> <n>` as each invocation ends. test:api's audit (`tests/api/do-audit.ts`) holds every invocation the run made to its ceiling. `test/alarm-budgets.test.ts` drives the alarms' largest steps a full page at a time.

| Class | Ceiling | Worst case, and what bounds it |
|---|---|---|
| Repo | 32 | Alarm, in three kinds of turn. The record turn makes ≤ 2 (engine 1, D1 1). The check archive turn makes ≤ 20 (`ARCHIVE_PAGE` R2 puts; its next page waits a second, so the other turn runs between pages). The other turn makes ≤ 27: CI's dispatch retries 8 (`DISPATCH_RETRY_BATCH` 4 × the Account's admission and the dispatch), artifacts 1, the outbox ≤ 4 twice (3 rounds and a storage report), tree mirror 1, repack 1, pack collection 1, sweep 3, storage report 1, CI charges 1, CI logs 1, the involvement backfill 1. RPC: `commitFiles` ≤ 28 (`COMMIT_TRIES` 4 × 7, or, when push hooks judge the commit, `JUDGED_TRIES` 3 × 9: the engine's push-hooks call and a Loader call more per try); `restoreCommit` ≤ 6; `update` ≤ 10 (push hooks judging a write route's ref: an engine call and a Loader call); anything else ≤ 8. |
| Account | 32 | Alarm ≤ 26: an owner lookup 1, one page of paged work (the first of: revocation cascade ≤ 9, the V2 walk ≤ 10, an orphan job ≤ 10, a retirement ≤ 12 or a chain re-stored ≤ 9, each `RETIRE_PAGE`/`CASCADE_PAGE` 8), the outbox ≤ 3, billing's drain ≤ 10 (`DRAIN_BATCH` 5 × 2). RPC: `revokeTree` ≤ 14. |
| Registry | 32 | Alarm ≤ 16: `MIRROR_PAGES_PER_ALARM` 8 rounds of a drain batch and, once the outbox is empty, a prune query; + ≤ 9 once, for D1 migrations not yet applied. RPC: `sync` ≤ 25 (the same catch-up, then a flush of `MIRROR_PAGES_PER_FLUSH` 8, a seed page and another flush); each write ≤ 8. |
| Tenant | 16 | Alarm ≤ 11: `DELIVER_HOMES` 8 receives, the facts query, `forgetFacts`, the reach page. RPC: local storage. |
| Inbox | 16 | Alarm ≤ 9: the settle turn asks the Tenant once who may read (`readersOf`, for ≤ `SETTLE_TURN` slots of one tenant, `src/events/inbox.ts`), and the push pass sends at most `PUSH_PER_TURN` (8) Web Pushes, one fetch each (`src/events/channels.ts`). RPC ≤ 1: `deliver` is local storage only (the slot waits to settle), except with `NOTIFY_SETTLE=0`, where it settles inline with that one `readersOf`. |
| Engine, Runner | 16 | No binding calls: each starts its container and forwards to it. |
| EngineEgress, RunnerEgress | 16 | One `/internal` route each, bounded as the Worker's are. |

## Fetch (upload-pack)

Both protocol v0/v1 and v2 are served. With `Git-Protocol: version=2`, `info/refs` returns the v2 capability advertisement: `ls-refs` and `fetch=shallow filter`. The gateway answers `ls-refs` itself, from the Repo DO, through wire. A v2 `fetch` takes the same paths as a v0 request. v0 advertises `multi_ack_detailed side-band-64k side-band ofs-delta no-progress shallow deepen-since deepen-relative filter include-tag allow-tip-sha1-in-want allow-reachable-sha1-in-want`. Responses carry `x-githost-path: stream|engine|ls-refs`.

- **Streamed in the Worker:** full clones (`done`, no `have`, no shallow, deepen or filter) when no pack holds duplicates and there are at most 8 packs. Invariant: the streamed path never emits an object twice. Any pack that might overlap another (`duplicates > 0`, counted by the engine or marked by the DO) sends the clone to the engine, which writes each object once. The Worker sends `NAK` (v0) or `packfile` (v2), then every stored pack back to back as one pack: a header with the summed count, each pack minus its own header and trailer, and a new SHA-1 trailer computed as bytes pass (`PackConcat` in `crates/wire`, via wasm). Framing is side-band-64k. Nothing is inflated and memory stays constant. This is valid because stored packs are self-contained (`no-thin`) and OFS_DELTA offsets are relative.
- **Engine:** everything else, at `POST /repos/<repo>/upload-pack` with headers `x-githost-packs`, `x-githost-tags` (`tag:peeled,...` for include-tag) and `x-githost-protocol` (`0` or `2`). The engine answers stateless negotiation (v0 `multi_ack_detailed`; v2 `acknowledgments`/`ready`) and computes the shallow boundary for `deepen N`, `deepen-relative` and `deepen-since`, sending the `shallow`/`unshallow` lines in v0 or the `shallow-info` section in v2. It walks commits from the wants, hiding the common commits or cutting at the boundary. It counts objects with `gix-pack`: boundary commits with full trees, other commits as additions against their parents, tags as they are. It then applies the filter (`blob:none`, `blob:limit=<n>[kmg]`, `tree:0`; objects wanted explicitly are always sent), adds tags for include-tag, and copies entries and deltas from the stored packs. The pack never comes back in the engine's response (bounded bodies). The engine stores it in R2 under a temporary `<repo>/fetch-<id>.pack` key, single put or multipart, and answers with only the protocol lines that precede it, plus headers `x-githost-pack-key`, `-pack-bytes` and `-sideband`. The Worker sends those lines, streams the pack from R2 with one `get` in side-band frames, and deletes it at the end or on cancel. Production also wants an R2 lifecycle rule on `fetch-` keys, for a Worker that dies mid-stream.
- **Not yet:** `deepen-not`, other filters, push-aligned incremental fetches in the Worker.

## Engine interface

The gateway reaches the engine at `ENGINE_URL` with `x-githost-secret: INTERNAL_SECRET`. Locally that is a loopback port that `serve.ts` passes in with `--var`. In production it is the `ENGINE` Container binding (`src/container.ts`, `wrangler.production.jsonc`): one container per repository, started by the `Engine` Durable Object with `ctx.container`. It serves the same HTTP interface, and `engineFetch` in `src/budget.ts` picks the binding when it exists. The container has no internet access; its `--gateway` is `http://gateway.internal`, which `interceptOutboundHttp` routes to the `EngineEgress` entrypoint, serving `/internal/packs` with the Worker's R2 binding. See `docs/selfhost/deploy.md`. The engine holds no authority: its disk cache (`<state>/engine/<repo>/objects/pack`, plus `keys/` markers and `staging/`) can be rebuilt from R2 at any time.

- `GET /health`
- `POST /repos/<repo>/warm` → 204: prewarm on intent to push (`src/prewarm.ts`): a writer's `GET info/refs?service=git-receive-pack`, at most once a minute per repository and 30 repositories a minute per isolate. Reaching the engine starts its container; the engine does nothing more.
- `POST /repos/<repo>/receive-pack` with headers `x-githost-key`, `x-githost-skip`, `x-githost-packs` and `x-githost-tips`, and the raw receive-pack body → `{error, stored, objects, bytes, duplicates, tips: [{oid, kind, peeled}]}`
- `POST /repos/<repo>/repack` with `{packs, merge, key}` → `{key, objects, bytes}`, the merged pack stored in R2
- `POST /repos/<repo>/upload-pack` with header `x-githost-packs: key,...` and the client's request body → the upload-pack response, streamed
- `POST /engine/code/<action>` with `{repo, packs, ...}` in the body (the repo goes in the body because names may become `owner/name`; `engineFetch` routes it to the repo's container by the `x-githost-repo` header). See "Engine: code reads".
- `GET /memory` → `{rss, rss_peak, anon, anon_peak}` in bytes: what the engine process holds now and at most since it started. `anon` leaves out mapped pack pages (Linux RssAnon; macOS phys_footprint); `anon_peak` is 0 on Linux. For measurement (program `projects/platform/tools/engine-measure.ts`).

## Engine sizing and the awake set

One Engine DO and one container per repository, sized by the repository at each start (`src/engine-size.ts`, `src/container.ts`): the instance type goes in `ctx.container.start({instance})`. Production uses the `durable_object` scheduling policy, which has no `max_instances`: what bounds the engines running at once is the account, 60 TiB of container memory and 15,000 vCPU (Cloudflare's defaults). Whichever runs out first bounds the engines awake; past it a start fails, and so does every engine call to a sleeping repository.

What an engine uses (measured on a native engine, program `projects/platform/notebooks/engine-ceiling.md`, on repositories of 59k and 982k objects). A push indexes its pack in about **100 MiB + 200 B per object** (59k objects: 118 MiB; 982k: 290 MiB). Serving barely depends on size: every read, fetch and clone measured stayed under 400 MiB. A repack, copied one entry at a time, holds about the largest object it copies. Bytes don't predict memory; object count does. Disk is what bytes bind.

**Disk.** An engine's disk holds every live pack of its repository with its index (`ensure_packs`), and at peak, beside them: a merge's output M (at most the packs it merges, at most R_max, 4 GiB), a clone the engine writes before storing it (about the packs, P), and pushes staged until a pack list adopts them (at most 100 MB each, `MAX_REQUEST_BODY`). A repack writes its output once: `store_counts` streams it into the indexer, which writes the only copy, and uploads that. A refill from R2 streams into the indexer too. So P bytes of packs need P + M + P and a reserve (`reserveFor`: 300 MB plus about 30 bytes an object for indexes), that is 3P while P is under R_max and 2P + R_max past it, with 250 MB to spare for the code caches (blame, highlighting, search segments). That sets the byte limits.

| Class | Instance | Holds | Awake ceiling | Memory per 2-minute wake |
|---|---|---|---|---|
| small | basic (1 GiB, 1/4 vCPU, 4 GB disk) | ≤ 2M objects and ≤ 1.1 GB of packs | 60,000 (vCPU) | $0.0003 |
| medium | standard-1 (4 GiB, 1/2 vCPU, 8 GB) | ≤ 12M objects and ≤ 2.3 GB | 15,360 (memory) | $0.0012 |
| large | standard-2 (6 GiB, 1 vCPU, 12 GB) | ≤ 18M objects and ≤ 3.5 GB | 10,240 (memory) | $0.0018 |
| x-large | standard-3 (8 GiB, 2 vCPU, 16 GB) | ≤ 24M objects and ≤ 5 GB | 7,500 (vCPU) | $0.0024 |
| xx-large | standard-4 (12 GiB, 4 vCPU, 20 GB) | any | 3,750 (vCPU) | $0.0036 |

The object limits leave about half of each class's memory to spare (a 2M-object push needs about 0.5 GiB; a 12M-object one about 2.5 GiB; 24M about 4.6 GiB). standard-4 holds any repository, but its disk holds the peak only to about 7 GB of packs. Past that a repack or an engine-served clone can run out of disk until the engine caches packs partially (program `projects/platform/issues/engine-partial-cache.md`). A small class is slower on big work, not riskier: index-pack and fetches are CPU-bound, so the 982k-object push that took 8 s here would take tens of seconds on basic.

The Repo DO says the repository's size (the live packs' objects and bytes, `x-githost-objects` and `x-githost-bytes`) on the calls that know it: receive-pack and the repack. The Engine DO keeps the largest it has been told, and starts the smallest class that holds it. An empty repository, or one whose object count it hasn't been told, starts large (standard-2, or larger if the bytes it has been told need it), so the first push of an imported project fits. Every call says the running class's object limit (`x-githost-max-objects`). The engine reads a push's object count from its pack header before indexing it, and refuses a push that would take the repository past the limit with git's own `unpack` error: "githost is starting a larger one: push again". Its answer carries `x-githost-needs-objects`. The Engine DO keeps that count and stops the container, so the retry starts the class that holds it. The kept count only grows, so the retry, which reports the size from before the push, isn't refused again. Bytes need no refusal, since one push fits in each class's reserve. Once a call says the repository's bytes (or objects) are past the running class's (`outgrown`), the Engine DO stops the container between calls, as for a refusal, and that call starts the class that holds it. A repository that shrinks keeps its class, which only costs memory. `ENGINE_CLASS_OBJECTS` and `ENGINE_CLASS_BYTES` ("<small>,<medium>[,…]") replace the first limits, for tests and operators. Locally, with no Engine DO, `engineFetch` keeps the same size per repository and sends the same limit, so the refusal and the retry, and a class outgrown by bytes, are tested end to end (battery part `engine-size`).

**Restarts.** The Engine DO stops a container in three cases: after a refusal, once the repository has outgrown its class, and once the engine has taken in half its class's memory in push bytes since it started (512 MiB on basic, 2 GiB on standard-1, 3 GiB on standard-2, 4 and 6 GiB on standard-3 and -4; `restartAfter`). The second is a guard. On macOS the engine's anonymous memory grew by about a pack per push and stayed, and Linux hasn't been measured yet; if it does the same, a run of big pushes would exhaust a basic engine within one idle window. It comes out once the first deploy's RssAnon check shows that nothing is kept. A stop happens between calls, never during one. The Engine DO counts its calls in flight, each until its response body has been read or cancelled. A stop waits for the last of them, at most 60 s. Calls that arrive meanwhile wait for the stop and start the new container, so a retried push reaches the larger class. A call still in flight at the deadline is cut off, and its client sees git's own "RPC failed; HTTP 500" (a fetch) or "502 … the remote end hung up" (a push), or an API 500. A cut push applies nothing, and running the command again works (program `projects/platform/tools/engine-cut.ts`).

An engine sleeps `ENGINE_IDLE_MS` (2 minutes by default) after its last call, and its memory is billed as provisioned while it runs: for a large engine, 6 GiB × $0.0000025/GiB-s × 120 s ≈ $0.0018 a wake before CPU ($0.027 at 30 minutes). The awake set is the rate of distinct repositories woken times the idle time: at all large, the account fits 10,240 repositories woken in any 2 minutes, 153,600 in half an hour (10,240 in half an hour at a 30-minute idle); at all small, 60,000 and 900,000. The trade is cold starts: an engine call after 2 quiet minutes waits for the container (1–3 s, Cloudflare's figure) and the refill of its packs from R2 (locally 30–200 ms at p50 for 2–21 MB of packs; program `projects/platform/notebooks/push.md`, "Cold engine"). A push hides most of it: its discovery prewarms while git builds the pack.

What wakes an engine: any engine call (`budget.ts` `engineFetch`; the Engine DO starts a sleeping container for every call). Pushes; code reads (commits, compare, tree, blob, raw, readme, blame, archives, v3 contents and git objects, pull-request diffs and files, search); fetches, shallow, filtered and past-8-pack clones; and background work (repack, the tree mirror, record passes, collab and search queues). Not: plain full clones (streamed from R2), `info/refs`, the record, board and conversation reads, a page view (no prewarm since engine-ceiling). A stranger's code read about a fixed commit wakes an engine once per Cloudflare location. An anonymous caller's engine call whose payload names only full commit or object ids (tree, blob, readme, highlight, blame, contents, object, commit, commits, log and history from given ids, compare and diff between two ids, archive) is answered from the Cache API after the first (`code/engine.ts`, `strangerReads`). The key is the repository's storage key, the action and the whole payload but packs. Only 200s are kept: a timeout or a pack not yet refilled can answer 200 next time. Answers are kept a day; archives, whose answer is a tmp/ key the engine keeps 12 hours, are kept an hour. Visibility isn't the cache's job: every route reads the repository's state and authorizes the caller before any engine call, so a repository made private is refused on the next request. A miss costs two more subrequests (match and put) and a hit one, instead of the engine call. Members' reads are untouched. So a crawler wakes each public repository's engine once per location rather than on every pass: locally, three passes over 20 public repositories made 339 engine calls each before (20 wakes a pass); with the cache, 299, then none (program `projects/platform/notebooks/engine-cache.md`). A crawler's first read of a repository still wakes it.

## Engine: code reads (`crates/engine/src/code.rs`, `apps/gateway/src/code/`)

The gateway resolves refs to commit ids from the Repo DO's state and makes one engine call per request. Actions: `tree`, `blob`, `log`, `commits`, `diff` (the original reads, from `api.rs`), `commit` (a commit with its files), `history` (by path), `blame`, `compare`, `contents` and `object` (for the v3 shapes), `archive`, and `highlight`. Work that grows with history is capped per call:

- **History by path** walks commits newest first in a commit-time priority queue (equal times first-in, first-out, as git). A commit is listed when the path's entry differs from every parent's. When it matches a parent's (TREESAME), only that parent is followed. At most 20,000 commits per call; the continuation is the walk's frontier, a list of commit ids, which the gateway hands out as a `cursor` in a `Link` header.
- **Blame** is gix's `blame_file` with rename tracking. Results are cached on the engine's disk under `<repo>/cache/blame/<commit>/`, keyed by (path, ranges): a commit's blame never changes.
- **Compare** counts both sides with hidden-set walks (capped at 100,000 each), lists ≤250 commits per page oldest first, and diffs merge-base → head for ≤300 files (patches ≤1 MB). Files are listed by path before any blob is read, so the cap bounds the work as well as the output.
- **The record summary** (`record`, `crates/engine/src/record.rs`) is the one action the Repo DO calls, not a request. The DO's alarm calls it after ref updates, coalesced 1.5 s (`src/repo/record.ts`). It reads `.githost/config` at the default branch's tip (`config.rs`, a strict YAML subset shared with the hooks), detects projects (every directory holding a status or plan file, nested, each with its nearest project above as parent), and returns the status document, the projects with their work attributed by deepest path, notes, branches with ahead and behind, cross-branch activity, and the "For you" lines. Every walk is capped by a constant at the top of the file. The DO resolves the authors' accounts in one D1 query and stores the result: the summary as one row, and the projects and their activity as rows of their own (`record_projects`, `record_activity`), so a page is a parent lookup and a range on the path key. `GET /api/repos/:repo/record[?project=]` reads a page back from DO SQL.
- **Archives** stream gix's worktree into `tar.gz` or `zip` on disk, then upload through `/internal/packs` (one put, or multipart in ≤64 MiB parts) as `<repo>/archive-<tree>-<prefix hash>.<ext>`. `packKey` maps that to `tmp/`, which the R2 lifecycle rule expires. A marker on the engine's disk reuses the object for 12 hours. The Worker streams it with one R2 get. If the object has gone, the Worker asks again with `force`.

The GitHub v3 shapes (`src/code/v3.ts`) are a route table that `src/v3mount.ts` mounts under `/api/v3` until platform's router does.

## Local state

`serve.ts` keeps all state in `$GITHOST_STATE_DIR`, or in a fresh temporary directory on each run: `wrangler/` holds DO SQLite and R2, and `engine/` holds the pack cache. The internal secret is random on each run.

## Gates

`pnpm gate:quick` (`node scripts/gate.ts`) is the quick gate a change passes before it lands on `main`. It starts with three checks that take a second: nothing under `node_modules` is tracked; **TypeScript only** (`scripts/sources.ts`): no tracked `.js`, `.mjs`, `.cjs`, `.jsx`, `.mts` or `.cts` outside `node_modules` (Node runs `.ts` directly; there are no exceptions), and in `.ts`, `.tsx` and `.astro` no double cast (`as unknown as`), no eslint or oxlint disable or enable directive, and no `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck` (each hit as `path:line: why`); and **no machine paths** (`scripts/paths.ts`): no home path naming a real account (`/Users/…/`, `/home/…/`, `C:\Users\…`) and none of the program's machine folders, in the tracked tree or in the messages of the commits being landed (`origin/main..HEAD`, or `GATE_BASE`). A hit fails the gate naming `file:line` or the commit. Write a placeholder instead (`<checkout>`, `<name>`, `$ROOT`, `$USER`), or derive the path at run time; a line that must show a real shape carries the marker `paths-ok`. The checks' own tests, and the binary cache's, are the `paths` suite. It builds once (`scripts/build.ts`, under the checkout's build lock), then runs every suite at once, each in its own process group, with its own `TMPDIR` (so its own serve state) and no `PORT` (each runner picks a free port):

The gate and the battery start at once, whatever the machine's load: the operating system schedules the work, and waiting for a quiet machine only stalled landings.

| Suite | Command |
|---|---|
| `paths` | `node --test tests/paths/*.test.ts tests/build/*.test.ts`: the preflight checks' own tests |
| `plugin` | `node --test plugins/githost/test/*.test.ts`: githost's Claude Code plugin against a stand-in for its wire |
| `tsc` | `pnpm typecheck`: the root `tsconfig.json` (scripts/ and tests/, as Node runs them: erasable syntax only, `.ts` imports), then each app's |
| `fmt` | `pnpm fmt:check`: the TypeScript as oxfmt formats it (`.oxfmtrc.json`; `pnpm fmt` fixes it). A branch from before the reformat is carried over it by `node scripts/fmt-rebase.ts`, which reformats its commits instead of merging them |
| `lint` | `pnpm lint`: oxlint, type-aware, the whole of `.oxlintrc.json`: its correctness rules, no `any` or unsafe use of one, strict booleans with no allowances, no unnecessary condition or type assertion, no misused or floating promises, type-only imports. There are no exceptions in the code: `scripts/sources.ts` refuses disable comments. |
| `unit` | `pnpm -r test` (gateway vitest in the Workers pool, web `node --test`; the web's in-browser checks only when the change touches pages) |
| `cargo` | `cargo test --workspace --offline` |
| `api/1`, `api/2` | `node tests/api/run.ts --serve --shard accounts,search,limits,plans` and `--skip accounts,search,limits,plans`: test:api in two shards, each on its own host (below) |
| `web` | `node tests/web/run.ts --serve` (its real-browser pass only when the change touches pages) |
| `battery` | `BATTERY_SKIP_LARGE=1 ACCEPTANCE_TOKEN=<random> node tests/battery/run.ts --serve` |
| `gh` | `node tests/gh/run.ts --serve`: the real GitHub CLI, pinned (`tests/gh/fetch-gh.ts` downloads and verifies it once per machine; docs/api/gh.md "gh"), against its own serve, with its query catalog enforced |
| `upgrade` | `node tests/upgrade/run.ts`: state an older pinned githost wrote, served by this code, and back |
| `signin` | `node tests/signin/run.ts --serve`: sign-in with GitHub, Google and OIDC against a local mock identity provider |
| `billing` | `node tests/billing/run.ts --serve`: plans and Stripe against Stripe's pinned stripe-mock |
| `ui` | `node tests/ui/run.ts --serve --rule all --every-page`: every page's status and layout checks at two widths; skipped unless the change touches `apps/web` or `tests/ui` |
| `serve` | `node tests/serve/run.ts`, when the checkout has it, after `unit` |
| `selfhost` | `node tests/selfhost/run.ts --no-build`: `pnpm selfhost --dry-run` against a recording stand-in for wrangler, after `unit` |

The serves that test:api, test:web and the battery start get `GITHOST_PREBUILT=<dir>`: serve builds nothing, and runs copies of the engine, the runner and the web UI's `dist` from `<dir>`, so parallel serves neither queue on the build lock nor lose files to another suite's build (unit's `apps/web/test/ui.test.ts` runs `astro build` into `apps/web/dist`). test:serve runs without it, since it deletes the engine binary to test a cold start, and it starts after unit, since both build the web UI.

test:api is split into parts (`PARTS` in `tests/api/run.ts`: core, accounts, code, ci, v3, acceptance, budget, agents, tokens, collab, graphql, releases, forks, limits, plans, engine-size, search, delegation, provenance, conversation, retire, record, conversations, files, mcp, plugin, oauth, hooks). After the shared setup, `--shard a,b` runs only those parts and `--skip a,b` runs all the others. Each shard ends with the final checks: serve leaves no state, and the subrequest audit of that shard's own requests. Without either flag it runs every part in order, as before. A part that reads what an earlier one left is listed in `NEEDS` (v3 needs core; search needs accounts), and a shard without it is refused. gate:quick runs two shards: accounts, search, limits and plans (`API_FIRST`; search waits ~90 s on its queue whatever the load, and limits and plans, on their own hosts, use the idle CPU meanwhile), and `--skip accounts,search,limits,plans` for the rest, which includes any part added later. Two hosts, not more: with four, every CPU-bound part slowed 3–7× and test:api took longer than whole. `--no-api-shards` runs test:api whole.

It prints each suite's result, duration and log path (`$TMPDIR/githost-gate-*/<suite>.log`, kept), and exits 0 only if every suite passed. `--only api,web` runs just those suites (`api` is every api shard, `api/2` one) (after a clean rebase, the landing rules name which to rerun); `--list` lists them; `--cargo-jobs N` caps cargo test's jobs. `GATE_JOBS=<n>` (opt-in) runs at most n suites at a time; unset, every suite starts at once.

**A machine-wide cap on test serves.** Every suite that starts a serve takes a slot first (`scripts/serve-slots.ts`), and holds it until it exits. At most `GITHOST_SERVE_SLOTS` (default 4; 0 turns the cap off) suites serve at once on a machine, whoever runs them: each serve is a wrangler, a workerd, an engine and a runner, with their ports and CPU, and many checkouts gating at once ran a machine out of loopback ports. The slots are directories beside the binary cache (`<cache>/../serve-slots/slot-<i>`, each prepared whole with its holder's beat and renamed into place, which fails while the slot is there), so every checkout that shares the cache shares the cap; with the cache off there is no cap. A slot is per suite, so a suite that runs a second serve alongside its first (api's limits and plans hosts) never waits on itself. A holder's heartbeat is touched every 15 s, and a slot whose heartbeat is over 90 s old is taken over, which frees the slot of a suite that died (another checkout's process can't be checked from a sandbox). A takeover moves the stale slot to a name of its own and puts it back if what it moved turns out fresh, so two waiters that both judged one slot stale can't both hold it; and a holder touches or frees its slot only while the beat names it. A suite takes its slot before it starts its serve, so the wait never counts against a serve's start-up timeouts, and it logs while it waits. A gate's own outer bound (`bounded.sh`, say) does include the wait. `pnpm acceptance:serve` never takes a slot.

**Sharing built binaries between checkouts.** `scripts/build.ts` takes the engine and runner from a per-user cache when another checkout already built them from the same sources, and publishes what it builds (`scripts/bin-cache.ts`). By default the cache is `<the platform's per-user cache directory>/githost/bin` and keeps 4 entries of each binary. `GITHOST_BIN_CACHE=<dir>` moves it and keeps 40, and `GITHOST_BIN_CACHE=off` turns it off. Most commits don't touch the Rust sources: in githost's own history, 7% of main's commits did. So most fresh clones would otherwise spend about three of their four install minutes recompiling identical binaries (projects/platform/notebooks/install.md in the program repository). Only the user's own builds fill it, and nothing is downloaded. The directory is created mode 0700, and a directory or binary owned by another uid, or writable by group or others, is not used. An entry is keyed by the binary's source hash (the one `--source-hash` reports and serve checks), the host triple and the compiler. Publishing is atomic, and two checkouts building the same sources at once build once: the second waits for the first. Flags the source hash doesn't cover (`RUSTFLAGS`, `CARGO_PROFILE_*`, …) turn it off for that build. Entries unused for a week go, and all but the newest 40 of each binary. The gate's `serve` suite runs without it, since its cold check needs cargo. The cache is trusted as the checkout is: anyone who can write the folder could plant a binary that every checkout using it then runs, and `--source-hash` is what the binary says of itself. Hence the ownership check. Share a directory only among checkouts of one user (one program's agents).
