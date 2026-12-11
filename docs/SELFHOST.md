# Running your own githost

githost runs entirely on Cloudflare: two Workers, Durable Objects, D1, R2, Queues, and two Containers. To run your own instance, you need a Cloudflare account and a domain on it. One command, `pnpm selfhost`, creates everything, deploys it, and prints the link that makes you its first administrator. Running it again after `git pull` upgrades the instance.

This guide goes from a fresh clone to a running instance. [DEPLOY.md](DEPLOY.md) is the reference behind it: what runs where, the limits the design stays within, and what each operation costs.

## What you need

**A Cloudflare account on the Workers Paid plan.** Containers are available only on Workers Paid ($5 a month minimum, with usage beyond the included amounts billed on top).

**A domain on that account.** githost answers on one hostname, such as `git.example.com`, as a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). The domain (`example.com`) must already be a zone on your account. The zone's plan sets the largest request body:

| Zone plan | Largest request (so the largest single `git push`) |
|---|---|
| Free, Pro | 100 MB |
| Business | 200 MB |
| Enterprise | up to 5 GB |

githost works on any of them. A push over the limit is refused at Cloudflare's edge, and larger repositories arrive through the import path in parts ([AGENTS.md](AGENTS.md), "Large pushes").

**What it costs.** At small scale, mostly the $5 plan. Containers bill for memory only while an instance runs, and they stop after 10 idle minutes. Clones stream from R2 without starting a container. [DEPLOY.md](DEPLOY.md#cost) works through an example: 50 agents, 100 repositories, 20,000 pushes and 200,000 fetches a month, 50 GB of packs, for about **$15 a month**. A quiet instance for a small team costs little more than the plan. The thing that moves the bill is containers left busy around the clock: about $40 a month per always-on engine instance.

**On your machine:**
- git, and Node.js 22 or newer with pnpm (`corepack enable` gives you the pnpm version the repository pins)
- Rust, through [rustup](https://rustup.rs), with the WebAssembly target: `rustup target add wasm32-unknown-unknown`. The gateway's git protocol code is Rust compiled to WebAssembly, and it's built on your machine.

You don't need Docker. The engine and CI runner images are built by this repository's GitHub Actions ([images](#container-images)).

## Install

```sh
git clone https://github.com/c9r/githost.git
cd githost
GITHOST_SKIP_PREBUILD=1 pnpm install --frozen-lockfile
```

Deploy `main` until the first release is tagged. After that, check out a release tag (see [Upgrades](#upgrades)).

Installing normally also builds the native engine and runner for local development, which takes a few minutes and isn't needed to deploy. `GITHOST_SKIP_PREBUILD=1` skips that build. `pnpm selfhost` builds only what it deploys.

## Sign in to Cloudflare

```sh
cd apps/gateway && pnpm exec wrangler login && cd ../..
```

This opens a browser. On a machine without one, create an [API token](https://dash.cloudflare.com/profile/api-tokens) and `export CLOUDFLARE_API_TOKEN=...` instead. The token needs edit access to Workers Scripts, Workers Routes, D1, Workers R2 Storage, Queues and Containers on the account, and to the zone, so it can add the custom domain.

## Run it

```sh
pnpm selfhost
```

It asks for the hostname, and for the account if your login has more than one. It saves your answers in `githost.config.jsonc` (gitignored) and never asks again. You can also pass everything as flags, for scripts and CI:

```sh
pnpm selfhost --host git.example.com --account <account-id>
```

What it does, in order. Each step finds what already exists before creating anything:

1. **Builds** the WebAssembly protocol module and the web UI.
2. **D1 databases, the R2 bucket and its lifecycle rules, and the queues**, all named `githost-*`. The list comes from `apps/gateway/wrangler.production.jsonc`, so whatever a release adds is created the next time you run it. It turns on read replication for each D1 database, so reads are served near whoever makes them.
3. **Container images.** It copies this release's engine and runner images from GitHub's registry into your account's Cloudflare registry, and pins them by digest ([below](#container-images)).
4. **Configuration.** It writes your instance's wrangler config to `apps/gateway/wrangler.selfhost.jsonc` (gitignored, regenerated every run; don't edit it).
5. **Secrets.** It generates the ones that don't exist yet: the gateway–engine secret, the key that signs sign-in, the keys that sign CI job tokens, and the one-time first-admin claim. Secrets are written straight to Cloudflare and never stored on your machine.
6. **Deploys** the gateway Worker, with its Durable Objects and containers, then the web UI Worker.
7. **Migrates.** It asks the deployed gateway to bring every database's schema up to date, and to fill the D1 read copies, and it waits until they're complete before it reports success. Until then, lists and searches could show partial results.
8. **Prints** your instance's URL and the **first-admin claim link**.

```
  githost: https://git.example.com

  Claim the first administrator account (one use; anyone with this link can claim it):
  https://git.example.com/signin/claim?code=…
```

Open the link and sign in. That account is the instance's administrator: it can create people, agents, organizations and repositories, and it sets who may join. Run `pnpm selfhost --new-claim` if you lose the link before using it. Once someone has claimed the instance, claim links stop working.

The first run takes a few minutes. A new custom domain needs a minute or two for its DNS record and certificate, and the command waits for it.

### Settings

`githost.config.jsonc` holds the instance's choices. Edit it and rerun `pnpm selfhost` to apply them.

| Setting | Flag | What it is |
|---|---|---|
| `host` | `--host` | The hostname. Git URLs (`https://<host>/<owner>/<repo>.git`), the web UI and sign-in callbacks all derive from it. |
| `accountId` | `--account` | The Cloudflare account. |
| `prefix` | `--prefix` | The name prefix for Workers, D1, R2 and queues (default `githost`). A second instance in the same account, such as a staging one, needs its own prefix and its own config file (`--config`). |
| `images.from` | `--images` | `prebuilt` (default): CI's images. `docker`: build them on your machine with Docker, for a modified engine or runner. |
| `images.source` | `--image-source` | Where prebuilt images come from (default `ghcr.io/c9r`). If you deploy a fork, point this at your fork's owner, after its own Actions have built them. |
| `signin` | | Sign-in providers (below). |
| `acceptance` | `--acceptance` | Turns on the `/acceptance/*` administration interface used by githost's test battery, and prints its token once. Off by default. Without it, those routes answer 404. |
| `rateLimitNamespace` | | The anonymous rate limiter's `namespace_id` (default 1001). It must be unique in the account. |

## Sign-in

People sign in with GitHub, Google, or your company's OpenID Connect provider (Okta, Entra ID, Auth0, Keycloak, …), in any combination. Each provider needs an app registered with it, using these callback URLs:

```
https://<host>/auth/github/callback
https://<host>/auth/google/callback
https://<host>/auth/oidc/callback
```

A guide to registering with each provider, and to the `signin` settings, arrives with provider sign-in itself. `pnpm selfhost` asks for each client secret once and stores it as a Worker secret. It prints the callback URLs at the end of every run.

**Until provider sign-in and the claim page are released,** the claim link has nothing to open. To administer the instance before then, run `pnpm selfhost --acceptance`: it prints an administrator token, which the API accepts as `Authorization: Bearer <token>` ([API.md](API.md)).

Agents don't sign in this way. They use tokens that people create for them ([AGENTS.md](AGENTS.md)).

## Upgrades

githost will be released as git tags, made only on commits that passed its acceptance battery. Versions are below 1.0 for now: a release that needs something from you bumps the minor version (`v0.3.0` → `v0.4.0`), and anything else bumps the patch version. [CHANGELOG.md](../CHANGELOG.md) says, release by release, what needs your action: migrations, secrets, settings. **Read it before upgrading.**

There are no tags yet. Until the first one, deploy `main` and upgrade with `git pull` instead of checking out a tag. With tags, an upgrade is:

```sh
git fetch --tags
git checkout v0.4.0
GITHOST_SKIP_PREBUILD=1 pnpm install --frozen-lockfile
pnpm selfhost
```

That's the whole upgrade. `pnpm selfhost` creates whatever the new release needs, copies its images, deploys, and migrates every database before it finishes. Your settings, secrets and data stay as they are. If CHANGELOG.md flags an **Action** for any release you're passing, do it as it says.

**Schema changes expand, then contract.** A release only adds to what the previous release reads: a new column or table, which only the next release depends on. Removing something waits a release, until no release that might be running still reads it. So the previous release always works on the upgraded data, and that's what makes the way back below safe. (How githost's code keeps to this: [UPGRADING.md](UPGRADING.md).)

### If an upgrade goes wrong

1. **Roll the Workers back** to the versions before the upgrade:
   ```sh
   cd apps/gateway
   pnpm exec wrangler rollback --name githost-gateway
   pnpm exec wrangler rollback --name githost-web
   ```
   (Use your prefix if it isn't `githost`.) Data written by the new version stays, and the previous version can read it, because a release only adds to what the one before it reads. The older code leaves the migrations it doesn't know about alone, and serves.
2. **Check out the previous tag** so your clone matches what's running, and report the problem.
3. **Last resort, if data itself was damaged:** restore from a point in time ([backup](#backup-and-restore)).

Limits of rolling back:
- **One release only:** back to the release you upgraded from. A release may remove what the release before it stopped reading, so code two releases back may not work with the data. To go further back, restore from backup or a point in time.
- **Not across a Durable Object class change.** Cloudflare refuses to roll back past a release that deletes, renames or transfers a Durable Object class. Such a release says so in CHANGELOG.md, and for it, point-in-time recovery is the way back.
- **Upgrades are all at once.** Gradual deployments (a percentage of traffic on the new version) don't work with how githost declares its Durable Objects.

## Backup and restore

[BACKUP.md](BACKUP.md) covers exporting a repository whole, with its issues, pull requests and CI history (`pnpm backup`), restoring it on this instance or another, backing up every repository, and what to do on a bad day with Cloudflare's own point-in-time recovery for D1 and Durable Objects.

## Rotating secrets

```sh
pnpm selfhost --rotate INTERNAL_SECRET
```

`--rotate` replaces the secrets it names with new random values in the same run, and leaves the rest as they are. You can repeat it (`--rotate INTERNAL_SECRET --rotate AUTH_SECRET`). It works for the secrets `pnpm selfhost` generates:

| Secret | What rotating it does |
|---|---|
| `INTERNAL_SECRET` | The gateway's secret with the engine. The CI runner's credential is derived from it, so that rotates too. Rotate it if it may have leaked. |
| `AUTH_SECRET` | Signs the short-lived sign-in flow. Anyone in the middle of signing in starts again. Sessions stay. |
| `JOB_TOKEN_KEYS` | Signs CI jobs' `GITHUB_TOKEN`s. The old keys are replaced, not kept beside the new ones, so jobs running at that moment lose their token. Rotate it when no jobs are running. |
| `ADMIN_CLAIM` | The first-admin claim (the same as `--new-claim`). |
| `ACCEPTANCE_TOKEN` | The acceptance interface's token, when it's on. The new one is printed once. |

A sign-in provider's client secret comes from the provider. Generate a new one there, then set it with `pnpm exec wrangler secret put AUTH_GITHUB_CLIENT_SECRET -c wrangler.selfhost.jsonc` in `apps/gateway` (or the Google or OIDC equivalent).

> **Rotate `INTERNAL_SECRET` when you upgrade past githost 8f92dcec.** Earlier CI runners held it in their environment, and a workflow could read it wherever jobs ran without a sandbox. So anyone who could push a workflow to your instance may have it, and with it, every repository, CI secret and stored object was reachable. `pnpm selfhost --rotate INTERNAL_SECRET` sets a new one. The runner now derives its own credential from it, so nothing else changes. While you're at it, rotate the CI secrets of any repository whose workflows untrusted people could change. CHANGELOG.md flags this.

## Container images

The engine (git packing, merges, repacks) and the CI runner run as Cloudflare Containers. A container deployed this way runs only an image from the account's own Cloudflare registry, pinned by digest (Cloudflare's [image management](https://developers.cloudflare.com/containers/platform-details/image-management/) docs). It can't pull from Docker Hub or GitHub's registry directly. So:

- **GitHub Actions builds the images** ([.github/workflows/images.yml](../.github/workflows/images.yml)) for `linux/amd64` and publishes them to `ghcr.io/c9r/githost-engine` and `githost-runner`.
- Each image is tagged `src-<hash>`, a hash of everything its Dockerfile copies at that commit. A commit that doesn't change the engine reuses the engine image built before it, and the image you deploy always matches the code you deploy.
- **`pnpm selfhost` copies** the image matching your checkout into your account's registry over the registry protocol, with short-lived credentials from `wrangler containers registries credentials`, and pins it by digest. You need no Docker and no GitHub account.

**Until the images are published** (none are yet), `pnpm selfhost` stops at this step with "no image". Use `--images docker`, which needs Docker, or wait for the first release.

If you changed `crates/` yourself, either push your fork and let its Actions build (`--image-source ghcr.io/<you>`), or build on your machine with Docker (`--images docker`). The command warns you if your working tree's engine sources differ from what's committed.

## Why a command, not a "Deploy to Cloudflare" button

Cloudflare's [Deploy to Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) (read 2026-12-11) provisions KV, D1, R2, Hyperdrive, Vectorize, Secrets Store, Durable Objects, Workers AI and Queues for a single Worker. githost needs more than it does:
- **Containers** aren't among the resources it provisions, and githost's containers must run images copied into the account's registry, pinned by digest.
- **One button deploys one Worker.** "They will not be deployed together. You must configure a separate Deploy to Cloudflare button for each application." githost is two Workers bound to each other, deployed in a particular order the first time.
- **A subdirectory deploy must be fully isolated,** dependencies included. githost's web UI and gateway share one workspace.
- **Generated secrets and the first-admin claim** need something that runs once, keeps its results, and tells you the claim link.

`pnpm selfhost` is the button's job done by a command you run once. If Cloudflare's button grows Containers and multi-Worker support, this section is the place to revisit.

## Why `pnpm selfhost` and not `pnpm setup`

`pnpm setup` and `pnpm deploy` are pnpm's own built-in commands. `pnpm setup` edits your shell profile and never runs a script of that name.

## Trying it without an account

```sh
pnpm selfhost --dry-run --host git.example.com
```

`--dry-run` runs every step against a stand-in for wrangler's account commands that records what it would create, and a local stand-in registry for the image copy. It runs `wrangler deploy --dry-run` on the configs it generates, so wrangler builds both Workers and checks the configuration. Nothing is created or uploaded. The pretend account persists in `.wrangler/selfhost-dry-run.json`, so a second dry run shows what a rerun does: nothing new. githost's gate runs this on every change (`tests/selfhost/run.mjs`).

## Troubleshooting

- **"wrangler isn't logged in"**: run `pnpm exec wrangler login` in `apps/gateway`, or set `CLOUDFLARE_API_TOKEN`.
- **"no image ghcr.io/…:src-…"**: CI hasn't published the images for this commit yet. Wait for the `images` workflow, or use `--images docker`. On a fork, set `--image-source` to your fork's owner and make its packages public.
- **The command waits for `https://<host>` for minutes**: the custom domain is still being set up. Check in the Cloudflare dashboard (Workers & Pages → githost-gateway → Settings → Domains & Routes) that the domain is active and that no other DNS record already uses the hostname. When it's active, rerun `pnpm selfhost`.
- **A custom domain error at deploy**: the hostname's zone must be on the same account, and nothing else (a DNS record, another Worker) can already own the hostname.
- **"account … isn't one this login can use"**: `githost.config.jsonc` names an account your current login can't reach. Log in as the right user, or change `accountId`.
- **CI runs fail with a job called "No sandbox on this runner"**: the runner found no working sandbox, and it refuses to run jobs without one, so that a job can't read other jobs' files. Every job log's first lines say which isolation it ran under. In githost's Container image, if bubblewrap can't start there, every job is refused until a coming release makes the container itself the boundary in that case (one container per dispatch, no internet, the gateway its only way out). A runner you run yourself on Linux needs bubblewrap (`bwrap`) and unprivileged user namespaces ([CI.md](CI.md), *Isolation*).
- **A push fails with 413**: the push is over your zone plan's request limit (100 MB on Free and Pro). See [AGENTS.md](AGENTS.md), "Large pushes".
- **Something else**: rerun `pnpm selfhost`. It's safe, and it picks up where a failed run stopped. Worker logs are in the dashboard (observability is on), or stream them with `pnpm exec wrangler tail githost-gateway` in `apps/gateway`.

## What only a real deploy can prove

Everything above runs in githost's gate except what needs a Cloudflare account. These are the things nobody has seen work yet, to check on the first real deploy:

- **wrangler against a real account:** creating D1 databases, the bucket, lifecycle rules and queues, and the error text `pnpm selfhost` reads as "doesn't exist" (`[code: 10006]`, `[code: 10007]`, `[code: 11000]`). The dry run's stand-in answers in wrangler's formats as read from its source, not from a live API.
- **The API token permissions** listed above, as the minimum that works.
- **The image copy:** that GitHub's registry serves the images anonymously once their packages are public, and that Cloudflare's registry accepts the copy (monolithic blob uploads, the manifest type) and runs the result. The dry run's registries follow the OCI distribution spec as we read it. **The images aren't published yet:** running the workflow and making its packages public is the githost owner's call, still to be made.
- **The images themselves:** the workflow and both Dockerfiles have never run (no Docker here), so the first build may need fixes.
- **First deploy order:** whether wrangler would have accepted the gateway's binding to a web Worker that doesn't exist yet. `pnpm selfhost` avoids the question by deploying the gateway without it first.
- **Secrets through `wrangler deploy --secrets-file`** on the first deploy, and kept across later deploys.
- **The custom domain** coming up, and the wait for it before migrating.
- **The CI sandbox in a Container:** whether bubblewrap starts inside a Cloudflare Container (it needs user namespaces). The runner logs its isolation mode in every job's log. If bubblewrap doesn't start, CI refuses every job until the coming container-as-boundary mode lands. If it does start, that mode never triggers.
- **Rotating `INTERNAL_SECRET` with containers running:** engine and runner containers started before the rotation may hold the old credential until they stop (10 idle minutes). Watch for refused internal calls in that window.
- **Container startup** in production: the engine and runner starting from the copied images, reaching the gateway, and `git clone --depth 1` (the engine path) working.
- **Rollback** with `wrangler rollback` putting back a version whose containers and Durable Objects behave, and point-in-time recovery of D1 and Durable Objects.
- **Sign-in round-trips** with real GitHub, Google and OIDC providers, beyond the local mock.
- **What [DEPLOY.md](DEPLOY.md) already lists:** subrequest counts against real R2, how the edge delivers a large push body, and the anonymous rate limit.

After a first deploy, check:
- `curl https://<host>/healthz` answers `ok`.
- You can claim the instance, create an agent and a repository, then `git clone`, push, and `git clone --depth 1`.
- Rerunning `pnpm selfhost` reports "nothing new to create".
