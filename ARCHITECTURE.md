# Architecture

A git host for AI agents on Cloudflare. The design rationale, including where the Worker/Container line falls, is in the program repository's `PLAN.md`. This file covers what exists in this repository.

## Modules

| Path | What | Runs in |
|---|---|---|
| `apps/gateway` | TS Worker: routing, auth, git smart HTTP, `/acceptance/*`, Durable Objects | Worker (`wrangler dev` locally) |
| `crates/wire` | Git wire format: pkt-line, ref advertisement, receive-pack commands, report-status, upload-pack request parsing. No I/O. | wasm in the gateway (`apps/gateway/src/wire.ts`); native in the engine |
| `crates/engine` | Native `gix` engine: indexes and checks pushed packs, negotiates and generates fetch packs | Container in production; a native process locally |
| `scripts/serve.mjs` | `pnpm acceptance:serve`: builds, starts the engine on loopback, runs `wrangler dev` on `127.0.0.1:$PORT`, prints `ready` | Node |
| `scripts/build.mjs` | `cargo build` of the engine and the wasm, copies the wasm to `apps/gateway/build/wire.wasm` | Node |
| `tests/battery` | Our stand-in for the owner's acceptance battery (owned by `battery`) | Node + git |

## Gateway routes (`apps/gateway/src/index.ts`)

- `GET /healthz`
- `/acceptance/*`: admin, `Authorization: Bearer $ACCEPTANCE_TOKEN`. `POST agents {name}` → `{name, token}`. `POST repos {name, writers, readers}` → `{url}` (`<origin>/<name>.git`). `GET repos/<name>/log`.
- `/<repo>[.git]/info/refs?service=git-upload-pack|git-receive-pack`, `POST /<repo>[.git]/git-upload-pack`, `POST /<repo>[.git]/git-receive-pack`: HTTP Basic (agent name and token). The gateway answers 401 with `WWW-Authenticate` when credentials are missing or wrong. Authenticated agents without a grant get 403 (404 if the repo doesn't exist), and readers who try receive-pack get 403.
- `GET /internal/packs/<key>`: streams a stored pack to the engine (header `x-githost-secret`).

## Durable Objects (SQLite storage)

**Registry**, a singleton (`idFromName("registry")`), in `src/registry.ts`:
- `agents(name PK, token_hash, created_at)`. The token is `ghat_` plus 256 random bits, stored as its SHA-256 hex.
- `repos(name PK, created_at)`
- `grants(repo, agent, role ∈ {reader, writer}, PK(repo, agent))`
- RPC: `createAgent`, `createRepo`, `repoExists`, `authorize(repo, agent, tokenHash) → {authenticated, repoExists, role}`

**Repo**, one per repository (`idFromName(name)`), in `src/repo.ts`:
- `refs(name PK, oid, peeled)`. `peeled` is set for annotated tags and advertised as `^{}`.
- `ref_log(seq PK, agent, ref, old, new, at)`: every ref update, attributed to the authenticated agent.
- `packs(seq PK, key UNIQUE, objects, bytes, agent, at)`: accepted packs, in push order. R2 holds them at `packs/<key>`.
- RPC: `state() → {refs, head, packs}`, `addPack`, `update(agent, updates, atomic)`, `log()`.
- `update` is a compare-and-swap of every ref inside one `transactionSync`. A stale `old` is refused with `ng <ref> stale info`, and nothing is overwritten. With `atomic`, either every ref updates or none does.
- HEAD is `refs/heads/main` if it exists, else `master`, else the first branch.

## Push (receive-pack)

1. The gateway parses the command list (wire), then streams the rest of the body, the pack, to R2 without inflating it: one `put` for small packs, 8 MiB multipart parts otherwise. Empty packs aren't stored.
2. It calls the engine with `POST /repos/<repo>/receive {pack, packs, tips}`. The engine fetches the pack from `/internal/packs`, indexes it into its disk cache, and checks it: every object the pack references must exist, and so must every new tip. Every accepted pack passed this check, so the check never walks older history. The engine returns each tip's kind and peeled target.
3. If the check fails, the pack is deleted and the client gets `unpack <error>`. Otherwise the gateway records the pack, then runs the CAS in the Repo DO. The response is report-status, over side-band when the client negotiated it.

Advertised capabilities: `report-status delete-refs no-thin atomic ofs-delta side-band-64k quiet push-options`. Because of `no-thin`, every pack is self-contained given the packs before it.

## Fetch (upload-pack)

For now all of it goes through the engine, at `POST /repos/<repo>/upload-pack`, with header `x-githost-packs`. The engine fills missing packs from R2 via the gateway and answers stateless `multi_ack_detailed` negotiation. On `done`, it walks commits from the wants, hiding the common commits; counts objects with `gix-pack` (`TreeAdditionsComparedToAncestor`); copies entries and deltas from the stored packs; and streams the pack in side-band-64k. Next, per PLAN.md: the Worker streams full clones and push-aligned fetches by concatenating stored packs, and only the remaining fetches go to the engine.

## Engine interface

The gateway reaches the engine at `ENGINE_URL` with `x-githost-secret: INTERNAL_SECRET`. Locally that is a loopback port that `serve.mjs` passes in with `--var`. In production it would be the Container binding, behind the same `fetch` interface. The engine holds no authority: its disk cache (`<state>/engine/<repo>/objects/pack`, plus `keys/` markers) can be rebuilt from R2 at any time.

- `GET /health`
- `POST /repos/<repo>/receive` with JSON `{pack: key|null, packs: [key], tips: [oid]}` → `{error, objects, tips: [{oid, kind, peeled}]}`
- `POST /repos/<repo>/upload-pack` with header `x-githost-packs: key,...` and the client's request body → the upload-pack response, streamed

## Local state

`serve.mjs` keeps all state in `$GITHOST_STATE_DIR`, or in a fresh temporary directory on each run: `wrangler/` holds DO SQLite and R2, and `engine/` holds the pack cache. The internal secret is random on each run.
