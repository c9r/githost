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
- `GET /internal/packs/<key>` streams a stored pack to the engine, and `PUT /internal/packs/<key>/<n>` stores one segment (header `x-githost-secret`).

## Durable Objects (SQLite storage)

**Registry**, a singleton (`idFromName("registry")`), in `src/registry.ts`:
- `agents(name PK, token_hash, created_at)`. The token is `ghat_` plus 256 random bits, stored as its SHA-256 hex.
- `repos(name PK, created_at)`
- `grants(repo, agent, role ∈ {reader, writer}, PK(repo, agent))`
- RPC: `createAgent`, `createRepo`, `repoExists`, `authorize(repo, agent, tokenHash) → {authenticated, repoExists, role}`

**Repo**, one per repository (`idFromName(name)`), in `src/repo.ts`:
- `refs(name PK, oid, peeled)`. `peeled` is set for annotated tags and advertised as `^{}`.
- `ref_log(seq PK, agent, ref, old, new, at)`: every ref update, attributed to the authenticated agent.
- `packs(seq PK, key UNIQUE, objects, bytes, duplicates, agent, at)`: accepted packs, in push order. `duplicates` counts objects that earlier packs already held.
- RPC: `state() → {refs, head, packs}`, `packList()`, `addPack`, `update(agent, updates, atomic)`, `log()`.
- `update` is a compare-and-swap of every ref inside one `transactionSync`. A stale `old` is refused with `ng <ref> stale info`, and nothing is overwritten. With `atomic`, either every ref updates or none does.
- HEAD is `refs/heads/main` if it exists, else `master`, else the first branch.

## Push (receive-pack)

1. The gateway tees the request body. It parses the command list from one branch (wire, wasm) and pipes the other, untouched, to the engine: `POST /repos/<repo>/receive-pack`, with headers `x-githost-key`, `-skip` (command bytes), `-packs` and `-tips`. The pack never passes through JS chunk by chunk.
2. The engine spools the pack to disk and indexes it into its cache. It checks the pack: every object the pack references must exist, and so must every new tip. Every accepted pack passed this check, so the check never walks older history. Only then does the engine store the pack in R2, as segments, through the gateway's `PUT /internal/packs/<key>/<n>`. It returns `{stored, objects, bytes, duplicates, tips: [{oid, kind, peeled}]}`. A pack that fails is deleted, and the client gets `unpack <error>`.
3. The gateway records the pack, checks the ref names (and that branches point to commits), then runs the CAS in the Repo DO. The response is report-status, over side-band when the client negotiated it.

Advertised capabilities: `report-status delete-refs no-thin atomic ofs-delta side-band-64k quiet push-options`. Because of `no-thin`, every pack is self-contained given the packs before it.

## Pack storage (`src/packstore.ts`)

A pack is stored in R2 as fixed 16 MiB segments, `packs/<key>/<n>`, each written with a single `put` (the last one may be shorter). The engine writes them. Readers take any byte range and read each segment range whole (`arrayBuffer()`), then emit it in 1 MiB slices.

Measured locally: Miniflare's multipart uploads were about 50× slower than single puts, both writing and reading back. Pushing R2's 4 KiB body chunks through a JS stream one at a time cost about 17 s per 256 MB, against 0.2 s when segments are read whole. `wrangler dev`'s proxy adds about 200 µs per request chunk: git uploads 276 MB in 0.8 s to a plain sink, but takes about 7 s through it.

## Fetch (upload-pack)

Both protocol v0/v1 and v2 are served. With `Git-Protocol: version=2`, `info/refs` returns the v2 capability advertisement: `ls-refs` and `fetch=shallow filter`. The gateway answers `ls-refs` itself, from the Repo DO, through wire. A v2 `fetch` takes the same paths as a v0 request. v0 advertises `multi_ack_detailed side-band-64k side-band ofs-delta no-progress shallow deepen-since deepen-relative filter include-tag allow-tip-sha1-in-want allow-reachable-sha1-in-want`. Responses carry `x-githost-path: stream|engine|ls-refs`.

- **Streamed in the Worker:** full clones (`done`, no `have`, no shallow, deepen or filter) when no pack holds duplicates. The Worker sends `NAK` (v0) or `packfile` (v2), then every stored pack back to back as one pack: a header with the summed count, each pack minus its own header and trailer, and a new SHA-1 trailer computed as bytes pass (`PackConcat` in `crates/wire`, via wasm). Framing is side-band-64k. Nothing is inflated and memory stays constant. This is valid because stored packs are self-contained (`no-thin`) and OFS_DELTA offsets are relative.
- **Engine:** everything else, at `POST /repos/<repo>/upload-pack` with headers `x-githost-packs`, `x-githost-tags` (`tag:peeled,...` for include-tag) and `x-githost-protocol` (`0` or `2`). The engine answers stateless negotiation (v0 `multi_ack_detailed`; v2 `acknowledgments`/`ready`) and computes the shallow boundary for `deepen N`, `deepen-relative` and `deepen-since`, sending the `shallow`/`unshallow` lines in v0 or the `shallow-info` section in v2. It walks commits from the wants, hiding the common commits or cutting at the boundary. It counts objects with `gix-pack`: boundary commits with full trees, other commits as additions against their parents, tags as they are. It then applies the filter (`blob:none`, `blob:limit=<n>[kmg]`, `tree:0`; objects wanted explicitly are always sent), adds tags for include-tag, copies entries and deltas from the stored packs, and streams the pack in side-band-64k.
- **Not yet:** `deepen-not`, other filters, push-aligned incremental fetches in the Worker, repacking in the engine (which would clear duplicates).

## Engine interface

The gateway reaches the engine at `ENGINE_URL` with `x-githost-secret: INTERNAL_SECRET`. Locally that is a loopback port that `serve.mjs` passes in with `--var`. In production it would be the Container binding, behind the same `fetch` interface. The engine holds no authority: its disk cache (`<state>/engine/<repo>/objects/pack`, plus `keys/` markers) can be rebuilt from R2 at any time.

- `GET /health`
- `POST /repos/<repo>/receive-pack` with headers `x-githost-key`, `x-githost-skip`, `x-githost-packs` and `x-githost-tips`, and the raw receive-pack body → `{error, stored, objects, bytes, duplicates, tips: [{oid, kind, peeled}]}`
- `POST /repos/<repo>/upload-pack` with header `x-githost-packs: key,...` and the client's request body → the upload-pack response, streamed

## Local state

`serve.mjs` keeps all state in `$GITHOST_STATE_DIR`, or in a fresh temporary directory on each run: `wrangler/` holds DO SQLite and R2, and `engine/` holds the pack cache. The internal secret is random on each run.
