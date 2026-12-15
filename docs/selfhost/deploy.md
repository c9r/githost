---
title: Deploying
description: "What runs where, the limits the design stays within, plans and billing, and what each operation costs."
order: 7
---

# Deploying

This is the reference for what a githost deployment consists of, the limits it stays within, and what it costs. To deploy an instance, follow [Installing](index.md). `pnpm selfhost` does every step this page describes, and `pnpm selfhost --dry-run` checks them all without an account.

## What deploys where

| Piece                                                                                                    | Runs as                                                                                                                                                                                                             | Config                                                                                             |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Gateway (`apps/gateway`): git smart HTTP, `/api`, `/acceptance`, `/internal`                             | Worker `githost-gateway` on the owner's custom domain                                                                                                                                                               | `apps/gateway/cloudflare.config.ts`, its resources in `apps/gateway/resources.ts`                  |
| Repo                                                                                                     | Durable Objects (SQLite) in the gateway                                                                                                                                                                             | same, `exports`                                                                                    |
| Engine (`crates/engine`, native Rust): receive checks, shallow/filter/incremental packs, merges, repacks | Cloudflare Container, one instance per repository, started by the `Engine` Durable Object (`src/container.ts`)                                                                                                      | same, `containers`; image `crates/engine/Dockerfile`                                               |
| Web UI (`apps/web`, Astro)                                                                               | Worker `githost-web`, reached through the gateway's `WebService` service binding                                                                                                                                    | `apps/web/cloudflare.config.ts`                                                                    |
| Packs                                                                                                    | R2 bucket `githost-packs`: `packs/<repo>/<id>.pack`, and temporary fetch packs under `tmp/`                                                                                                                         | lifecycle rule below                                                                               |
| CI runner (`crates/runner`, native Rust): checks out, runs workflow jobs, reports back                   | Cloudflare Container, one instance per dispatch, started by the `Runner` Durable Object (`src/ci/runner.ts`); no internet, egress only to `gateway.internal` (`RunnerEgress`)                                       | `containers`; image `crates/runner/Dockerfile`                                                     |
| CI logs, artifacts, summaries                                                                            | R2 `githost-packs`, under the repository's storage key: whole logs `ci/r<id>/logs/<job>`, artifacts `ci/r<id>/artifacts/<id>.zip`, summaries `ci/r<id>/summaries/<job>`; live log parts `ci/live/r<id>/<job>/<seq>` | lifecycle rules below for `ci/live/` (7 days) and `ci/` (90 days); a repository's delete sweeps `ci/r<id>/` and `ci/live/r<id>/` |

The engine container has no internet access (`enableInternet: false`). Its only route out is `http://gateway.internal`, which the runtime hands to the gateway's `EngineEgress` entrypoint. That entrypoint serves the same `/internal/packs` routes as in local development, with the gateway's own R2 binding, one R2 call per request. No R2 API tokens exist anywhere. The container's disk is a cache: it refills from R2 after the container sleeps (2 minutes idle by default, `ENGINE_IDLE_MS`) or moves. A signed-in writer starting a push wakes it while git builds the pack (prewarm on intent, `src/prewarm.ts`), so a push rarely waits on the start. Reading a repository doesn't prewarm: a read that needs the engine starts it itself.

Instance type: chosen per repository at each start, by its object count and pack bytes. `basic` (1 GiB, 4 GB disk) for up to 2M objects and 1.6 GB of packs; `standard-1` (4 GiB, 8 GB) for up to 12M objects and 3.5 GB; `standard-2` (1 vCPU, 6 GiB, 12 GB) for up to 18M objects and 6.5 GB, and for an empty repository or one whose size isn't known yet, so the first push of an imported project fits; `standard-3` (2 vCPU, 8 GiB, 16 GB) for up to 24M objects and 10 GB; and `standard-4` (4 vCPU, 12 GiB, 20 GB) for anything larger (ARCHITECTURE.md, "Engine sizing and the awake set"). The byte limits are the disk's: a repository's packs and a merge must fit at once. Clones and archives the engine serves stream to R2 as they're written and take no disk. A push that outgrows its engine's class by objects is refused with "push again", and the retry starts the larger class; a repository that outgrows it by bytes moves up between calls. `ENGINE_CLASS_OBJECTS` and `ENGINE_CLASS_BYTES` ("<basic limit>,<standard-1 limit>[,…]") replace the first limits.

**How many containers can be awake at once.** Nothing in githost caps it. Containers under the Durable Object scheduling policy, which both the engine and the runner use, can't set `max_instances`. Cloudflare counts every running instance against the account's limits instead: by default 60 TiB of memory, 15,000 vCPU and 300 TB of disk at once ([Containers limits](https://developers.cloudflare.com/containers/platform/limits/)). Whichever runs out first sets the ceiling:

| Instance     | Memory, vCPU, disk | Awake at once if all were this type | What binds                             |
| ------------ | ------------------ | ----------------------------------- | -------------------------------------- |
| `basic`      | 1 GiB, 1/4, 4 GB   | 60,000                              | vCPU (memory alone would allow 61,440) |
| `standard-1` | 4 GiB, 1/2, 8 GB   | 15,360                              | memory                                 |
| `standard-2` | 6 GiB, 1, 12 GB    | 10,240                              | memory                                 |
| `standard-3` | 8 GiB, 2, 16 GB    | 7,500                               | vCPU (memory alone would allow 7,680)  |
| `standard-4` | 12 GiB, 4, 20 GB   | 3,750                               | vCPU (memory alone would allow 5,120)  |

A real instance mixes types, so add the instances up: each engine awake uses its class, and each CI run's runner is a `standard-2` until `RUNNER_IDLE_MS` after its last job. An engine stays awake `ENGINE_IDLE_MS` (2 minutes) after its last call, so the awake set is the number of distinct repositories called in any 2 minutes. Most repositories wake a `basic` engine (up to 1.6 GB of packs), so a ceiling of 60,000 means 60,000 repositories touched in 2 minutes. Each larger engine awake takes the room of several: a `standard-4` uses 16 `basic` engines' vCPU. Strangers' code reads of a commit already read come from Cloudflare's cache without waking one (ARCHITECTURE.md, "Engine sizing and the awake set").

**Past the limit,** a container doesn't start: `start()` fails, or the engine never answers its health check within 30 s. The call that needed it fails. A push gets git's own "RPC failed" or "the remote end hung up", an API read answers 500, and a CI run's job fails to start. Nothing queues or degrades in between, and repositories whose engines are already awake keep working. The failures stop as engines go idle.

**What to watch:** running container instances and their memory in the Cloudflare dashboard (Workers & Pages → Containers), against the account's limits, and 500s from the gateway on code reads and pushes. When peak use approaches the limit, ask Cloudflare to raise it. The limits "can be increased", but that's a request to Cloudflare, not a setting. A shorter `ENGINE_IDLE_MS` is the lever on your side: halving it halves the awake set for the same traffic.

Secrets (`pnpm selfhost` generates each one that the Worker doesn't have yet, keeps it in the instance's [secrets folder](index.md#the-secrets-folder), and uploads it with the deploy):

- `INTERNAL_SECRET`: gateway ↔ engine. A random 32 bytes. Neither the engine nor the CI runner gets it. The engine's containers get `GITHOST_ENGINE_SECRET` and `GITHOST_PROXY_KEY`, derived from it, and each call's own token, good for that repository's storage. The runner's get `GITHOST_RUNNER_SECRET`, derived from it, and each dispatch's own token ([CI and workflows](../using/ci.md), _Isolation_). Rotating it rotates them all (`pnpm selfhost --rotate INTERNAL_SECRET`).
- `ACCEPTANCE_TOKEN`: the administrator token for `/acceptance/*`. Set only with `pnpm selfhost --acceptance`. Without it, those three routes answer 404.
- `SETUP_TOKEN`: new on every `pnpm selfhost` run, and good for 30 minutes from it (its value starts with its expiry time). It is good only for `/-/setup/*` (`src/setup/migrate.ts`), which the command calls after deploying to migrate every store. Without it, or with a wrong or expired token, that route answers 404.
- `ADMIN_CLAIM` and `AUTH_SECRET`, plus each sign-in provider's client secret: sign-in ([Sign-in](signin.md)).
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`: billing, only if you run paid plans ("Billing with Stripe" below). These come from Stripe, so you put them yourself; `pnpm selfhost` leaves secrets the Worker already has alone. Without them there is no billing.
- `VAPID_KEYS`: the Web Push key pair, as JSON `{"publicKey", "privateKey"}` ([Push notifications](push.md)). Made once and kept: a new one unsubscribes every device. Without it, push is off.
- `JOB_TOKEN_KEYS`: keys that sign CI jobs' `GITHUB_TOKEN`s, as JSON `[{"kid": "k1", "key": "<base64 of 32 random bytes>"}]`. The first key signs and every key verifies, so to rotate: put the new key first, deploy, wait a day (tokens live at most 24 h), then drop the old one. Without it, jobs get no token.
- `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, with the vars `R2_S3_ENDPOINT` (`https://<account>.r2.cloudflarestorage.com`) and `R2_BUCKET` (the packs bucket): S3 credentials for the packs bucket alone, from an account API token with "Workers R2 Storage Bucket Item Write" on it (the key id is the token's id, the secret the SHA-256 of its value). `pnpm selfhost` makes them: it creates the token (`<p>-packs-s3`) with `cf accounts tokens create` when the gateway lacks the secrets, keeps the id and the hash in the secrets folder, and never writes or prints the token's value. The hash is the S3 secret itself, so it is guarded like every other value there. `--rotate R2_ACCESS_KEY_ID` makes a new token and deletes the old one once the gateway has the new one. With all four, import parts go straight to R2 by presigned URL (`src/presign.ts`), and never through a Worker. Without them, parts come through the gateway.
- `CI_SECRETS_KEYS`: keys that CI secrets (`gh secret set`) are stored under, in the same JSON shape. Each repository's secrets, and the private key they're sealed to in transit, are kept encrypted under a key derived from these, so a copy of storage, a backup or an export alone opens none of them. The first key encrypts and every key opens; a secret under an older key is encrypted again under the first when it's next used (a run, a write). To rotate: put a new key first, deploy, and keep the old one listed, since secrets no run has used since are still under it. Dropping a key loses every secret still under it, and their owners must set them again. `pnpm selfhost` makes it once and `--rotate` never replaces it. Without it, the instance refuses to keep secrets.

Each Worker's `cloudflare.config.ts` is one config for every mode: local development and the tests build it as it is, and a deploy builds it with `--mode production` and `GITHOST_INSTANCE` naming the instance file `pnpm selfhost` writes (`.cloudflare/selfhost/<hostname>/instance.json`, one per instance, and `instance-first.json` beside it for a first deploy; scripts/selfhost/instance.ts): the instance's hostname, `<prefix>-*` names, D1 ids, digest-pinned images, vars, and the secrets the gateway declares. Without an instance, a production build uses placeholders (`git.example.com`, `githost-*`).

### Optional settings

The gateway's optional settings are Worker vars. Put them under `vars` in `githost.config.jsonc`, each value a string, and rerun `pnpm selfhost`:

```jsonc
{
  "vars": {
    "CI_MAX_INFLIGHT_DISPATCHES": "50",
    "RUNNER_IDLE_MS": "60000"
  }
}
```

| Var                                          | Default                             | What it is                                                                                                                                                     |
| -------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLANS`                                      | unset: no plans, limits or metering | Plans and their limits, as JSON ("Plans and limits" below).                                                                                                    |
| `SIGNIN_JOIN`                                | unset: invite only                  | `open`: anyone with a verified email may join, once the instance is claimed, until an administrator sets a policy ([Sign-in](signin.md)).                      |
| `STRIPE_PORTAL_CONFIGURATION`                | the Stripe account's default        | A customer portal configuration id (`bpc_…`), with billing on ("Billing with Stripe" below).                                                                   |
| `CI_MAX_INFLIGHT_DISPATCHES`                 | `20`                                | At most this many CI dispatches of one repository in flight at once; `0` means no limit. The rest wait, queued ([CI and workflows](../using/ci.md), _Limits_). |
| `ENGINE_IDLE_MS`                             | `120000` (2 minutes)                | How long the engine container runs after its last request ("Plans and limits" below).                                                                          |
| `RUNNER_IDLE_MS`                             | `300000` (5 minutes)                | The CI runner's tail after a dispatch's last job.                                                                                                              |
| `ENGINE_CLASS_OBJECTS`, `ENGINE_CLASS_BYTES` | the limits in "What deploys where"  | The engine classes' object and pack-byte limits, `"<basic>,<standard-1>[,…]"`.                                                                                 |
| `REPACK_MAX_BYTES`                           | 4 GiB                               | The largest pack a repack merges into (`src/packstore.ts`).                                                                                                    |
| `HOOK_BACKOFF`                               | `60,300,1800,7200,21600`            | Webhook retry delays in seconds.                                                                                                                               |

`pnpm selfhost` refuses a var that is a secret (those go through `wrangler secret put`, as for Stripe below), one it sets itself (`PUBLIC_ORIGIN`, the sign-in vars, `VAPID_SUBJECT`), and the ones only local development and the tests use.

Never set `DEV_CLOCK` in production (only a local build sets it, and `pnpm selfhost` refuses it). It is the local demo switch: it turns on `/api/dev/clock`, which moves the clock of every timestamp the host records, and `/api/dev/r2`, which lists R2 object keys (storage keys, artifact and log names). Both are administrator-only, but neither belongs on a real host. Without it both answer 404, and test:api checks that.

The Workers as a production build makes them (`pnpm deploy:dry-run`, cf 1.1.0, 2026-12-14; each Worker's Build Output in `.cloudflare/output/v1/`, source maps and the web UI's static assets left out):

| Worker          | Size                                                                  | gzip    | Limit (Workers Paid) |
| --------------- | --------------------------------------------------------------------- | ------- | -------------------- |
| githost-gateway | 5.0 MiB (4.0 MiB of it the script, unminified; the rest wasm and SQL) | 1.2 MiB | 64 MiB uncompressed  |
| githost-web     | 4.7 MiB                                                               | 1.1 MiB | 64 MiB uncompressed  |

`pnpm deploy:dry-run` is `pnpm selfhost --dry-run --host git.example.com`: it builds both Workers for a pretend instance and checks each with `cf deploy --dry-run`, against a stand-in of Cloudflare's API, so it needs no account. The container images in it are references into a stand-in registry, recorded rather than built, so it needs no Docker either. A real run uses the image CI pushed for the commit, or builds it with Docker, in the account's registry, pinned by digest ([Container images](index.md#container-images)).

Production limits the design stays within:

- Subrequests: Paid allows 10,000 per invocation. The gateway stays at 16 or fewer by construction (`src/budget.ts`).
- Request bodies: 100 MB on Free and Pro zones. Larger pushes get 413; see [Large pushes](../using/repositories.md#large-pushes).
- Container and DO outgoing bodies: 100 MiB. Packs move through R2, never in a response body.

### Request bodies: the edge, and `acceptance:serve`

Locally, nothing stands in for Cloudflare's edge: `acceptance:serve` runs workerd on `$PORT` directly, and the gateway reads each body as the client sends it. So the gateway refuses a body over 100,000,000 bytes with a 413 itself, locally and deployed alike: one that declares its length before any of it is read, and a chunked one (git's large pushes) as its count passes the cap. Deployed, the edge takes a whole chunked push of over 100 MB and refuses it with its own `413` before the Worker sees any of it (measured on githost.ai, 2026-12-15), so git shows `RPC failed; HTTP 413` without the gateway's reason. The gateway's own 413, with its reason, is what a local serve answers.

The cost of reading a body as it trickles in: workerd reads a request body in 4 KB reads. A 286 MB push that is already there takes under a second, even on a loaded machine. Sent as git sends it (chunked, about 8 KB per write), every read waits and is woken again, about a million times per push. Under CPU contention that took 8–50 s, and minutes at load 200. Measurements are in the program repository, `projects/push-perf/notebooks/measurements.md`, 2026-12-10. Serve used to receive bodies whole in a Node front for that reason; it was removed so that every request reaches workerd with no Node hop, and push times locally are now recorded as they are, not as a target.

What plays this part in production, per Cloudflare's documentation (read 2026-12-10):

- **Body size.** The limit is the zone's plan, not the Workers plan: Free and Pro 100 MB, Business 200 MB, Enterprise up to 5 GB (self-serve, "Maximum Upload Size"). Over the limit, the edge answers `413 Request entity too large` ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). The proposed plan is Free or Pro, so a 283 MB `git push` is refused at the edge ([Large pushes](../using/repositories.md#large-pushes)). The gateway enforces the same cap locally.
- **Delivery.** Configuration Rules choose the request body buffering mode. Standard (the default) lets Cloudflare inspect a prefix of the body. Full "Buffers the entire request body before sending the request to your origin server". None streams it ([Configuration Rules settings](https://developers.cloudflare.com/rules/configuration-rules/settings/)). The documentation describes these modes for origins. It doesn't say how a Worker on the route receives the body, nor whether the deployed runtime pays the same per-read cost for a trickled body. **Unverified until a deploy:** measure a 90 MB push (under the cap) to the deployed gateway with Standard and with Full buffering.
- **To the Container.** A Container is reached only through its Durable Object, from the Worker ([Containers architecture](https://developers.cloudflare.com/containers/concepts/architecture/)). The gateway streams the push body to the engine through that binding. The documentation sets no limit on that body beyond the zone's request limit. The Container's own outbound bodies are capped at 100 MiB ([Containers limits](https://developers.cloudflare.com/containers/platform/limits/)).

### Rate limits: anonymous callers

`/api/v3` and `/api/graphql` count users, agents and jobs in their Durable Objects ([Rate limits](../api/rate-limits.md#rate-limits)); nothing to deploy for those. Anonymous callers are limited per IP by the Workers rate-limiting binding `AnonLimiter` (`ratelimits` in `apps/gateway/resources.ts`, `namespace_id` 1001, 60 requests per 60 s), which the local runtime emulates. At deploy time:

- **The period.** The binding allows a period of 10 or 60 seconds only ([Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), read 2026-12-10). So the production setting is 60 a minute, not GitHub's 60 an hour. If GitHub's figure matters, add a WAF rate-limiting rule on `/api/v3/*` and `/api/graphql` for requests without an `Authorization` header (counting period 1 hour, 60 requests per IP). That is a zone setting the owner configures and may bill, and nothing in the Worker changes.
- **Per location.** The binding counts per Cloudflare location, so an IP spread over locations gets more. That's the same caveat as GitHub's own anonymous limit being approximate.
- **`namespace_id`.** It must be unique in the account; change 1001 if the account already uses it.
- **Check after deploying:** 61 anonymous `curl https://<route>/api/v3/users/acceptance` within a minute from one IP gives a 403 from about the 61st (Cloudflare's rate-limiting binding counts approximately; githost.ai's first 403 came at the 62nd), with `X-RateLimit-Remaining: 0`.
- **Anonymous git** has two bindings of its own, so clones and fetches never spend an address's API allowance, nor the reverse. `GitStartLimiter` (`namespace_id` 1002) counts conversations begun, each `GET info/refs` (a clone, fetch or ls-remote), 100 per 10 s per IP. `GitLimiter` (1003) counts the POSTs that follow, 300 per 10 s per IP. Past either, git gets `429` with `Retry-After`. git prints a refused GET's body (`remote: This host begins at most 100 …`) and not a refused POST's (only `error: RPC failed; HTTP 429`), so the tighter limit is on the GET, where a person reads why; the POSTs' looser one stops only a client that skips it. git retries a `429` by itself, honoring `Retry-After`, when `http.maxRetries` is set (git 2.54 and later; it's 0, off, by default, and `git push`'s POSTs are never retried), so a CI box can ride out a refusal with `git config --global http.maxRetries 3`. Check after deploying: an anonymous `git ls-remote https://<host>/<owner>/<public-repo>` in a loop is served past 61 a minute, and past 100 in 10 s prints the `remote:` line.
- **The web UI's pages** call the gateway through its `UiApi` entrypoint (apps/web/cloudflare.config.ts's service binding names it), which isn't metered at all. So browsing counts against no API limit. Signed-out pages of public repositories count against `AnonLimiter` per client, under their own key (60 a minute), with no setting of their own. Deploy the gateway first, so the entrypoint exists when the web Worker binds to it (`pnpm selfhost` does, as below).

## Push hooks run in the Worker Loader

A repository's `.githost/register.ts` (docs/using/hooks.md) runs in a Dynamic Worker, through a
`worker_loaders` binding named `HookLoader`, which every instance binds: hooks are always on.

**What hooks cost.** Dynamic Workers need Workers Paid, and they bill only when used, so a host
pays nothing for hooks until a repository commits a `register.ts`
([Dynamic Workers pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)):

- requests and CPU time at Workers Standard rates, on your Workers bill. A Dynamic Worker bills
  CPU for more than its execution (the pricing page lists what's counted);
- $0.002 per unique Dynamic Worker per day, past 1,000 a month included. A Dynamic Worker is one
  repository's `register.ts` at one version, counted once a day however often it runs, and a
  repository registers at most 100 a day (docs/using/hooks.md, "Limits").

The built-ins (keep-comments) don't use it: githost runs those itself.

**Check on the first deploy.** Cloudflare's Dynamic Workers docs state the CPU
(`cpuMs`) and subrequest limits per call, which githost sets (50 ms, none), but not a dynamic
isolate's memory, nor whether its startup counts toward `cpuMs`. Locally neither is enforced.
Before strangers' repositories run hooks, push two hostile `register.ts` to a test repository and
read the results in `GET …/push-hooks` and the Workers dashboard:

- **Memory:** a hook that allocates 200 MB (`new Uint8Array(200e6).fill(1)`). Expected: the
  push is refused ("couldn't run"), and the next push still works.
- **Startup:** a `register.ts` whose top level spins for 2 s. githost imports `register.ts` on the
  first call rather than at startup, so its top level should run under `cpuMs`: expected, the
  push is refused within the 50 ms limit, not after seconds, and the dashboard shows no
  invocation's CPU above it. If instead the CPU shows the full 2 s (startup outside `cpuMs`),
  each cold isolate can cost up to the platform's startup limit. In that case, githost's runtime
  has to refuse a `register.ts` with top-level code (only declarations and `export function
  register` outside functions) before strangers' repositories run hooks; say so in
  docs/using/hooks.md.
- **Cost:** each new `register.ts` is a new Dynamic Worker for the day (billed past 1,000 a month),
  and a repository registers at most 100 a day (docs/using/hooks.md, "Limits"). Hook runs aren't
  metered by plans yet.

## Plans and limits (off by default)

githost is one product. A host with no `PLANS` var has no plans, no limits and no metering: everything above, unchanged. An operator who wants quotas sets `PLANS`, whether that's a service for other people (githost.ai is one) or a self-hosted instance that wants fair shares and no billing. Each plan is a named set of limits, and every account (a user or an org) has one: the `default` until it's changed. Billing (Stripe) is a separate switch on top: plans with a `stripePrice`, plus Stripe's secrets. Plans without prices are quotas with no billing. The code is in `apps/gateway/src/plans/`. What is metered, and how warnings and refusals read, is in [Plan and usage](../api/billing.md#plan-and-usage-plans-a-githost-extension).

`PLANS` is JSON, set as a string under `vars` in `githost.config.jsonc` ([Optional settings](#optional-settings)):

```json
{
  "default": "free",
  "grace": 1.1,
  "plans": {
    "free": { "label": "Free", "limits": { "ciMinutes": 500, "storage": 1000000000 } },
    "paid": { "label": "Paid", "price": "$10 a month", "stripePrice": "price_…", "limits": { "ciMinutes": 3000, "storage": 25000000000 } }
  }
}
```

- **Limits are in units people can predict.** `ciMinutes` counts CI minutes a calendar month (UTC): each job's own run time, rounded up to a minute per job, as GitHub counts Actions minutes. `storage` is bytes of everything kept for the account's repositories: live packs, release assets, CI artifacts and caches (not CI logs, which retention bounds). Uploads are checked when they're reserved, as pushes are. `repositories` and `agents` are counts (exact, no grace). A missing limit is no limit. A malformed `PLANS` fails every request rather than silently running without limits.
- **A plan's numbers are where warnings start, not a wall.** At 80% and 100% the account is told: in its inbox once each (once a month for CI minutes; for storage once per crossing, so storage that falls well below and rises again is told again), on its Billing page, in its repositories' headers (for their administrators), and in a `remote:` line on every push while it's over 80%. Refusing starts only past the number times `grace` (default 1.1, so 110%). A CI job that's already running always finishes.
- **Pushes are never charged or refused for time,** only for storage. What a push costs the operator in engine time (the engine runs until it has been idle `ENGINE_IDLE_MS`) is recorded per account as **engine minutes**, an operator's figure (pushes only, not the whole engine bill: fetches, merges, repacks and prewarming aren't in it): `GET /api/v3/admin/accounts/<login>/plan` shows it to site administrators, and nobody else sees it. It's how an operator spots the rare repository that keeps an engine up around the clock. The fair-use answer is to talk to that account, not to throttle it. Engine minutes are recorded only with plans on: recording them on every instance would add an Account DO call to every push.
- **`price`** is free text for people (the Billing page, a pricing page). **`stripePrice`** names the Stripe price that buys the plan (billing's Checkout).
- **What needs a limit** is only what costs the operator money: CI container time and storage. Repositories and agents cost nothing by themselves.
- **The plans above are one operator's example** (githost.ai's, as it happens): Free, $0, 500 CI minutes and 1 GB; Paid, $10 a month, 3,000 CI minutes and 25 GB. Nothing in githost assumes them: your plans are whatever your `PLANS` says.
- **Adding a plan** is a change to `PLANS`, no code. For example, for agent programs that run CI all day: `"program": {"label": "Program", "price": "$500 a month", "stripePrice": "price_…", "limits": {"ciMinutes": 300000, "storage": 100000000000}}`.
- **Idle times, general operator tools.** `ENGINE_IDLE_MS` (default 120000, 2 minutes) is how long the engine container runs after its last request. Prewarming (`src/prewarm.ts`) starts it when someone begins a push, so most pushes don't wait on the start. A code read or fetch after 2 quiet minutes waits on a cold start: 1–3 s for the container, plus the refill of its packs from R2 (Class B reads, nearly free). Raise it (1800000 is 30 minutes) to trade idle memory for fewer cold starts: each idle minute of an engine is $0.00015 (basic) to $0.0009 (standard-2) of memory. `RUNNER_IDLE_MS` (default 300000, 5 minutes) is the CI runner's tail after a dispatch's last job; it is never charged to the account. A dispatch is one run, so a long tail mostly serves re-runs. On a service, set it to 60000 (1 minute): a tail costs $0.00095 a minute idle, so a 5-minute tail adds about 44% to a 5-minute run's cost and 3.2× to a 1-minute run's, and 1 minute cuts those to about 9% and 1.4×. githost.ai's recommendation is `ENGINE_IDLE_MS=120000` and `RUNNER_IDLE_MS=60000`, to revisit with real figures. Both work with or without plans.
- **Setting a plan by hand:** `PUT /api/v3/admin/accounts/<login>/plan {"plan": "paid"}` with the administrator token.

A plan with `"listed": false` is the operator's own, for its own organization or dogfood: pricing and the billing page never show or offer it, and an administrator puts an account on it (`PUT /api/v3/admin/accounts/<login>/plan` with `{"plan"}`). Give it no limits to exempt that account. The default plan must be listed.

## Cost

Prices from Cloudflare's pricing pages (Workers Paid, December 2026):

| Item                              | Included / month | Then                                                              |
| --------------------------------- | ---------------- | ----------------------------------------------------------------- |
| Workers plan                      |                  | $5 / month minimum                                                |
| Worker requests                   | 10 M             | $0.30 / M                                                         |
| Worker CPU                        | 30 M CPU-ms      | $0.02 / M CPU-ms                                                  |
| DO requests                       | 1 M              | $0.15 / M                                                         |
| DO duration                       | 400,000 GB-s     | $12.50 / M GB-s                                                   |
| DO SQLite rows read / written     | 25 B / 50 M      | $0.001 / M, $1.00 / M                                             |
| DO storage                        | 5 GB-month       | $0.20 / GB-month                                                  |
| R2 storage                        | 10 GB-month      | $0.015 / GB-month ($0.0185 for new subscriptions from 2027-01-01) |
| R2 Class A (put, multipart parts) | 1 M              | $4.50 / M                                                         |
| R2 Class B (get, head)            | 10 M             | $0.36 / M                                                         |
| R2 egress                         |                  | free                                                              |
| Container memory                  | 25 GiB-hours     | $0.0000025 / GiB-s ($0.009 / GiB-hour)                            |
| Container CPU (active use only)   | 375 vCPU-minutes | $0.000020 / vCPU-s ($0.072 / vCPU-hour)                           |
| Container disk                    | 200 GB-hours     | $0.00000007 / GB-s                                                |
| Container egress (NA/EU)          | 1 TB             | $0.025 / GB                                                       |

Per operation:

| Operation                        | Worker requests          | DO calls | R2 ops                                                               | Engine           |
| -------------------------------- | ------------------------ | -------- | -------------------------------------------------------------------- | ---------------- |
| Clone                            | 2                        | 3        | ≤ 8 gets (B)                                                         | none if streamed |
| Fetch, shallow or filtered clone | 2                        | 3        | 1 put + 1 get + 1 delete (+ a multipart part per 16 MiB over 16 MiB) | 1 request        |
| Push                             | 2 + 1 per 64 MiB of pack | 4        | 1 put (A) per 64 MiB                                                 | 1 receive        |
| Repack (amortised)               | 1 per 64 MiB             | 1 alarm  | 1 put + 1 batched delete                                             | 1 request        |

The cost driver is container memory. A running instance is billed for its memory whether busy or not: a `standard-2` instance costs about $0.055 an hour for memory, plus CPU while it works. Everything else is small at the scale of an agent program.

Example: 50 agents, 100 repositories, 20,000 pushes and 200,000 fetches or clones a month, 50 GB of packs.

| Item                                                                                                           | Estimate                                                   |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Workers plan                                                                                                   | $5.00                                                      |
| Worker requests, about 0.6 M                                                                                   | included                                                   |
| DO requests, about 1.4 M                                                                                       | $0.06                                                      |
| R2 storage, 50 GB                                                                                              | $0.60                                                      |
| R2 operations, about 0.3 M Class A, 1 M Class B                                                                | included                                                   |
| Containers: about 4 instance-hours a day of `standard-2` (engine-path fetches, pushes, repacks), 120 h a month | memory 120 h × 6 GiB ≈ $6.50; CPU, about 30% busy, ≈ $2.10 |
| **Total**                                                                                                      | **≈ $15 / month**                                          |

What would move it:

- Containers left running: 10 repositories busy around the clock would add about $400 a month of memory. The idle timeout (`ENGINE_IDLE_MS`, 2 minutes by default), prewarming (`src/prewarm.ts`) and the instance type are the levers.
- Streamed clones cost no container time. Shallow, filtered and non-aligned fetches do.

## What `pnpm selfhost` runs

What the command in [Installing](index.md) does, as `cf` commands (run in `apps/gateway`), for anyone auditing it or doing a step by hand. `<p>` is the prefix (`githost`). Every account command prints the API's JSON, which the command reads.

1. `cf auth whoami --json`: the accounts your login can use. Every later command runs with `CLOUDFLARE_ACCOUNT_ID` set to the chosen one.
2. For each D1 database in `apps/gateway/resources.ts`: `cf d1 list --name <p>-<name>`, then `cf d1 create --name <p>-<name>` if it's absent. Then `cf d1 get <id>`, and if read replication isn't on, `cf d1 edit <id> --read-replication-mode auto`. Without replication, every read goes to the primary: correct, only not spread out. Nothing applies D1 migrations here: the writer DOs apply their own (step 8).
3. `cf r2 buckets get <p>-packs`, then `cf r2 buckets create --name <p>-packs` if it's absent. Then `cf r2 buckets lifecycle get <p>-packs`, and if any of githost's rules is missing or changed, `cf r2 buckets lifecycle replace <p>-packs --rules <json> --force` with every other rule it had plus githost's own, as `scripts/selfhost/lifecycle.ts` defines them. Every run puts them back, so a redeploy restores a rule someone removed or changed:
   - `expire-fetch-tmp`: `tmp/`, 1 day. Temporary objects: fetch packs a failed response left behind, archives, import uploads. The gateway and the engine write them expecting this rule.
   - `expire-ci-live`: `ci/live/`, 7 days. Live CI log parts, which nothing deletes by request (whole logs stay).
   - `abort-multipart`: every prefix, 2 days. Multipart uploads nobody finished: a killed runner's artifact or cache ([CI and workflows](../using/ci.md), _Caches_), a fetch pack whose Worker died, an import or a release asset whose client went away. Their parts are billed storage until a rule aborts them. R2's own default rule, which every bucket starts with, waits 7 days. It stays, because R2 applies the earliest rule that matches. Two days stays well clear of the slowest real upload: a client sending an import or a large release asset part by part over a slow link, paused overnight.
   - `expire-ci`: `ci/`, 90 days. CI logs, artifacts and summaries a missed sweep left behind. 90 days is the longest retention a repository may set (`log_retention_days` is capped there), since a longer one would be cut short by this rule. A cache entry lives under `ci/` too: one created more than 90 days ago is deleted even if it's still used, and the next restore misses.

   These rules are the backstop. githost deletes what it writes once it's used, and aborts the multipart uploads it starts when they end: each upload under a repository's storage (engine packs, imports and restores by parts, release assets, CI artifacts and caches) is recorded by that repository's Durable Object when it starts, and the object's alarm aborts it once past its deadline, a day after it started (`apps/gateway/src/repo/uploads.ts`). The rules catch what that misses, such as a deleted repository's uploads. A bucket set up by hand needs the same four rules.

   The API replaces the whole rule set, so the command always sends back the rules it read. `pnpm selfhost:check` reads them again and fails if one of githost's isn't in force.

4. For every queue the resources name (producers, consumers, dead-letter queues): `cf queues list`, then `cf queues create --queue-name <name>` for each that's absent.
5. `cf containers registries credentials generate registry.cloudflare.com --expiration-minutes 60 --permissions push --permissions pull`, then, for each image not already there, `docker build --platform linux/amd64` from its Dockerfile and `docker push` to `registry.cloudflare.com/<account>/githost-{engine,runner}:src-<hash>` (scripts/selfhost/images.ts names the tag).
6. `cf workers secrets list --worker <p>-gateway` (and `<p>-web`), so it generates only what's missing. If the gateway lacks `R2_ACCESS_KEY_ID` or `R2_SECRET_ACCESS_KEY` (or `--rotate R2_ACCESS_KEY_ID` asks), `cf accounts tokens list`, then `cf accounts tokens create --name <p>-packs-s3` with one policy: "Workers R2 Storage Bucket Item Write" on the packs bucket alone. It needs the sign-in's `account_api_tokens:create` scope, which `cf auth create` grants. After the deploy, `cf accounts tokens delete --force` removes any older token of that name. What it generates goes to the secrets folder's `githost-gateway.prod.env` first, and the sign-in providers' credentials come from its `githost-auth.prod.env`.
7. `cf build --mode production` of the web UI for the instance, then, on a first run, `cf deploy --mode production` of the gateway without its `WebService` binding (with `--secrets-file`), the web UI (`--prebuilt`), and the gateway again. Afterwards: the gateway, then the web UI. The web UI calls the gateway's `UiApi` entrypoint, so the gateway goes first. A deploy keeps every secret it isn't given, and fails if the config declares one the Worker neither has nor is given.
8. `POST https://<host>/-/setup/migrate` with `SETUP_TOKEN`, until it answers `"pending": 0`. This is the D1 sync (`src/mirror-sync.ts`) behind a third door: each call wakes every writer DO, which migrates its database and copies one bounded batch of rows. Until it reports `pending: 0`, reads may see an empty or partial D1, so the command doesn't report success before then. A site administrator can make the same call at `POST /api/admin/mirror/sync`. Locally, `scripts/serve.ts` makes it through `/internal/mirror/sync` (loopback only) before it prints "ready".

After a first deploy, also measure what only a deploy can show: a 90 MB stock `git push` (under the 100 MB cap), timed with the zone's request body buffering on Standard and then on Full (Configuration Rules). This settles whether the deployed edge and runtime read a trickled push body as slowly as local workerd does, which the local front (`scripts/front.ts`) assumes away. See "Request bodies" above. The rest of the checks after a first deploy are in [Installing](index.md#after-your-first-deploy).

## Billing with Stripe (optional)

githost has no billing unless you turn it on. Self-hosters normally never do. If you run paid plans on your own instance, with your own Stripe account, three things together turn it on:

1. A `PLANS` var in which at least one plan has a `stripePrice`. Plans and their limits are described with the plans configuration. Each plan is a name, a `label`, an optional `description`, optional limits, and for a paid plan the Stripe price id of its recurring price. `default` names the plan every account has until it pays, and falls back to after a subscription ends.
2. The `STRIPE_SECRET_KEY` secret: your account's secret key, or better a restricted key with write access to Customers, Checkout Sessions, Customer portal and Subscriptions.
3. The `STRIPE_WEBHOOK_SECRET` secret: the signing secret (`whsec_…`) of the webhook endpoint below.

If any of the three is missing, every `/api/billing/*` route answers 404 and the billing pages don't show. If `PLANS` is set without the Stripe secrets, plans and their limits still apply, with nothing to buy.

### What it does

- **Upgrading:** an account owner (a user for themselves, or an org's owner for the org) chooses a paid plan on the Billing page (Settings → Billing, or the org's settings). githost creates a Stripe customer for the account, records it in the account's Durable Object, and redirects to a Stripe Checkout Session in subscription mode for the plan's price. The session's `client_reference_id`, its metadata and the subscription's metadata name the account (`githost_account`, `githost_account_id`). Success and cancel both return to that page.
- **Managing:** "Manage billing" opens a Stripe customer portal session for the account's recorded customer. There the owner changes plan, updates the card, sees invoices, or cancels.
- **Webhooks:** `POST /api/billing/webhook` verifies `Stripe-Signature` (HMAC-SHA256, five minutes' tolerance) before reading anything else. It finds the account from githost's metadata, which is only a pointer. It checks the event's customer against the one the account recorded, and records the event id. Then it answers 200 straight away, with one Durable Object call. The account's own queue then applies the event, one at a time: it re-reads the subscription from Stripe, checks that the customer is again the account's, and sets the plan the subscription's current state entitles. So repeated, late and out-of-order deliveries all end at Stripe's current state.
- **Downgrades:** `active`, `trialing` and `past_due` keep the paid plan (`past_due` means Stripe is still retrying the card). `unpaid`, `canceled`, `incomplete_expired` and `paused` fall back to the default plan. Nothing is deleted. Over a limit, the exceeded resource becomes read-only until usage is back under it or the plan rises.
- **Deleting an account** must first cancel its subscriptions in Stripe (the Account DO's `billingCancelForDeletion`, which uses `DELETE /v1/subscriptions/:id`), and stop if that fails. githost has no account deletion yet. Whatever adds it calls this first.

The API version githost is written against is `2026-11-18.endive`. githost sends it on every call, and the webhook endpoint should use the same version.

### Turning it on

In Stripe's Dashboard, first in test mode, then the same again in live mode:

1. **Products and prices:** one product per paid plan, each with a recurring price. Put each price id (`price_…`) in that plan's `stripePrice`.
2. **Customer portal** (Settings → Billing → Customer portal): save a configuration that lets customers cancel (at period end is the kind choice), update payment methods and see invoices. To let them switch plans, add your plans' products and prices under "Subscriptions → customers can switch plans". To use a configuration other than the default, set its id (`bpc_…`) as the `STRIPE_PORTAL_CONFIGURATION` var ([Optional settings](#optional-settings)).
3. **Webhook endpoint** (Developers → Webhooks → Add destination): snapshot events, API version `2026-11-18.endive`, URL `https://<your origin>/api/billing/webhook`, and these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`.
   Or, with the API: `curl https://api.stripe.com/v1/webhook_endpoints -u "$STRIPE_SECRET_KEY:" -d url=https://<your origin>/api/billing/webhook -d api_version=2026-11-18.endive -d "enabled_events[]=checkout.session.completed" -d "enabled_events[]=customer.subscription.created" …` (one `enabled_events[]` per event). The response's `secret` is the signing secret.
4. **Secrets and plans:**
   `pnpm exec wrangler secret put STRIPE_SECRET_KEY --name <p>-gateway`
   `pnpm exec wrangler secret put STRIPE_WEBHOOK_SECRET --name <p>-gateway`
   (in `apps/gateway`, after a first `pnpm selfhost`: wrangler asks for each value without showing it, and the next `pnpm selfhost` keeps them; put them in the secrets folder's `githost-gateway.prod.env` too), and `PLANS` under `vars` in `githost.config.jsonc` ("Plans and limits" above). Then run `pnpm selfhost` again.

### Checking it against Stripe's test mode (one command)

With a test-mode secret key (Developers → API keys, test mode), on a machine with this checkout installed:

```
STRIPE_TEST_KEY=sk_test_… node scripts/stripe-check.ts
```

The script starts githost locally with billing on. It runs the pinned Stripe CLI's `stripe listen` (downloaded and verified on the first run), which forwards your test account's events to that githost. Then it goes through the whole round:

- it makes a test price (lookup key `githost_check_paid`, $1 a month, test mode);
- it signs a user up and starts Checkout, then checks the session Stripe holds;
- it subscribes the recorded customer with Stripe's test card;
- it waits for Stripe's real, signed webhooks to move the account to the paid plan;
- it opens the customer portal;
- it cancels in Stripe and waits for the account to fall back to free;
- it deletes the test customer.

`--interactive` prints the Checkout URL so you can pay in a browser with `4242 4242 4242 4242`. The script refuses live keys, and nothing it does is billed. The portal step needs the test-mode portal configuration saved once (step 2 above).

Without an account, `node tests/billing/run.ts --serve` runs the same flows against Stripe's official `stripe-mock`. That covers more cases (replays, reordering, bad signatures, wrong customers, Stripe being unreachable), with webhook fixtures signed as Stripe signs them.

This is the last page of the operator's path. Back to the start: [Installing](index.md).
