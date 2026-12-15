---
title: Installing
description: "From a fresh clone to a running instance on your Cloudflare account: what you need, installing, and running pnpm selfhost."
order: 1
---

# Installing

githost runs entirely on Cloudflare: two Workers, Durable Objects, D1, R2, Queues, and two Containers. To run your own instance, you need a Cloudflare account and a domain on it. `pnpm selfhost` creates the resources, deploys githost, and prints the link that makes you its first administrator. Running it again after `git pull` upgrades the instance.

This page is for whoever runs an instance. It goes from a fresh clone to a running instance: what you need, installing, and running `pnpm selfhost`. The pages after it follow an instance through its life:

1. **Installing** (this page): what you need, install, run.
2. [Sign-in](signin.md): letting users sign in with GitHub, Google or your organization's provider.
3. [Upgrading](upgrading.md): moving to a new release, required stops, and the way back if one goes wrong.
4. [Backups](backup.md): getting data out whole and putting it back, and what to do on a bad day.
5. [Data retention](retention.md): what's kept forever, what expires, and how a store's growth shows.
6. [Deploying](deploy.md): the reference behind all of it: what runs where, the limits the design stays within, and what each operation costs.
7. [Push notifications](push.md): the key that sends notifications to people's phones and browsers, and what the push services see.

When something goes wrong, [Troubleshooting](../using/troubleshooting.md#running-your-own-instance) has what each error from `pnpm selfhost` or the instance means, and what to do.

## What you need

**A Cloudflare account on the Workers Paid plan.** Containers are available only on Workers Paid ($5 a month minimum, with usage beyond the included amounts billed on top).

**R2 enabled on that account.** No bucket can be made until it is: in the dashboard, **Storage & databases › R2 › Overview**, and complete the checkout that adds an R2 subscription. R2 has a free tier.

**A domain on that account.** githost answers on one hostname, such as `git.example.com`, as a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). The domain (`example.com`) must already be a zone on your account. The zone's plan sets the largest request body:

| Zone plan  | Largest request (so the largest single `git push`) |
| ---------- | -------------------------------------------------- |
| Free, Pro  | 100 MB                                             |
| Business   | 200 MB                                             |
| Enterprise | up to 5 GB                                         |

githost works on any of them. A push over the limit is refused at Cloudflare's edge, and larger repositories arrive through the import path in parts ([Large pushes](../using/repositories.md#large-pushes)).

**What it costs.** At small scale, mostly the $5 plan. Containers bill for memory only while an instance runs: the engine stops after 2 idle minutes, and the CI runner 5 minutes after its last job. Clones stream from R2 without starting a container. [Deploying](deploy.md#cost) works through an example: 50 agents, 100 repositories, 20,000 pushes and 200,000 fetches a month, 50 GB of packs, for about **$15 a month**. A quiet instance for a small team costs little more than the plan. The thing that moves the bill is containers left busy around the clock: about $40 a month per always-on engine instance.

**On your machine:**

- git
- Node.js 24 (24.15 or later) or 26, the current LTS lines. It runs githost's TypeScript scripts directly.
- pnpm 12.29.0, the version the repository pins (`packageManager` in package.json). `corepack enable` gives you it, and another pnpm switches to it.
- Rust, through [rustup](https://rustup.rs), with the WebAssembly target: `rustup target add wasm32-unknown-unknown`. The gateway's git protocol code is Rust compiled to WebAssembly, and it's built on your machine.

You don't need Docker. The engine and CI runner images are built by this repository's GitHub Actions ([images](#container-images)).

## Install

Clone githost, check out the newest release, then install that release's dependencies:

```sh
git clone https://github.com/c9r/githost.git
cd githost
git checkout "$(git tag --sort=-v:refname | head -1)"   # the newest release, such as v0.6.0
GITHOST_SKIP_PREBUILD=1 pnpm install --frozen-lockfile
```

Releases are made only on commits that passed githost's acceptance battery; `main` between them isn't. Moving to a later release is in [Upgrading](upgrading.md#upgrades).

Installing normally also builds the native engine and runner for local development, which takes a few minutes and isn't needed to deploy. `GITHOST_SKIP_PREBUILD=1` skips that build. `pnpm selfhost` builds only what it deploys.

The engine and runner a local build compiles are kept in a per-user cache (`~/Library/Caches/githost/bin` on macOS, `~/.cache/githost/bin` on Linux, or under `$XDG_CACHE_HOME`), so another checkout of the same Rust sources reuses them instead of compiling again. Only your own builds fill it, and nothing is downloaded into it. `GITHOST_BIN_CACHE=off` turns it off. [Building locally](../contributing/building.md) has the details.

## Sign in to Cloudflare

```sh
pnpm exec cf auth create githost
```

`pnpm selfhost` drives Cloudflare with `cf`, Cloudflare's CLI, through a sign-in profile of its own, `githost`: cf's default login is shared by everything on the machine, and may be another of your accounts. `cf auth create githost` opens a browser and signs the profile in, once; its default grant covers everything the command does (D1, R2, queues, containers and their registry, Workers and their secrets, custom domains). Run it again to sign the profile in to another account. Each run binds the profile to the checkout (`cf auth activate githost <checkout>`), so a `cf` you run by hand there uses it too. `CLOUDFLARE_AUTH_PROFILE` names another profile.

The account is the one that holds your hostname's zone. A run whose profile can't reach that zone stops before it creates anything, and says so. On a machine without a browser, `cf auth create githost --no-browser` prints the link to open elsewhere. Or, to give the command no more than it needs, create an API token instead and `export CLOUDFLARE_API_TOKEN=...`.

### The API token

[My Profile → API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → **Create Custom Token**. Add these permissions, one row each:

| Scope   | Permission         | Access | What uses it                                                                       |
| ------- | ------------------ | ------ | ---------------------------------------------------------------------------------- |
| Account | Workers Scripts    | Edit   | deploying both Workers, their Durable Objects and secrets                          |
| Account | Containers         | Edit   | the engine and runner containers, and the registry credentials the image copy uses |
| Account | D1                 | Edit   | creating the D1 databases and turning on read replication                          |
| Account | Workers R2 Storage | Edit   | the bucket and its lifecycle rules                                                 |
| Account | Queues             | Edit   | creating the queues                                                                |
| Account | Account Settings   | Read   | finding the account (`cf auth whoami`)                                             |
| Zone    | Workers Routes     | Edit   | the custom domain on your hostname                                                 |
| Zone    | DNS                | Edit   | the custom domain's DNS record (may be needed; see below)                          |
| Zone    | Zone               | Read   | finding the zone the hostname is in (may be needed; see below)                     |
| User    | User Details       | Read   | `cf auth whoami`'s login line (optional)                                           |
| User    | Memberships        | Read   | `cf auth whoami`'s list of accounts                                                |

Then, under **Account Resources**, include only your account. Under **Zone Resources**, choose **Specific zone** and your domain (`example.com`). Leave **Client IP Address Filtering** empty, or set it to your machine's address. A **TTL** that ends after your deploy limits what a leaked token can do. The token is shown once. Keep it in a password manager, not in a file in the repository.

These names come from Cloudflare's [permissions list](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) and its [Workers roles](https://developers.cloudflare.com/workers/authorization/workers/) page (read 2026-12-11), which says a deploy that changes a custom domain needs Workers Routes write on that zone. A custom domain also gets a DNS record that Cloudflare creates, and neither page says whether the token needs DNS or Zone access for that, so the table includes both: they're limited to your one zone, and a missing one would stop the deploy halfway. Cloudflare doesn't document the minimum for containers or the registry either, so your first deploy confirms the list ([below](#after-your-first-deploy)). If a step fails with "Authentication error [code: 10000]", it names the call, and the row it needs is in the table.

## Run it

```sh
pnpm selfhost
```

It asks for the hostname, and for the account if your login has more than one. It saves your answers in `githost.config.jsonc` (gitignored) and never asks again. You can also pass everything as flags, for scripts and CI:

```sh
pnpm selfhost --host git.example.com --account <account-id>
```

First it checks, reading only, what would otherwise stop it partway or deploy something it shouldn't, and says all of it before it builds anything:

- **Uncommitted changes to tracked files** stop a deploy: the instance would run code no commit holds, while its version record names the commit. Commit them (a branch of your own is fine) or `git stash` them. Files git ignores, such as `githost.config.jsonc`, don't count, and `--dry-run` only warns.
- **A checkout that isn't a release** gets a warning naming the newest release, since only releases passed the acceptance battery.
- **R2 not enabled** on the account stops it, saying where to enable it.
- **On a first deploy, a DNS record already on the hostname** stops it. The custom domain makes its own record, and `cf deploy` would replace yours without asking. Delete the record if it's yours to replace, or choose another hostname. A record that only a wildcard (`*.example.com`) answers for is fine. A zone whose nameservers aren't Cloudflare's gets a warning: the custom domain needs the zone Active on your account.

Then, in order. Each step finds what already exists before creating anything:

1. **Builds** the WebAssembly protocol module.
2. **D1 databases, the R2 bucket and its lifecycle rules, and the queues**, all named `githost-*`. The list comes from `apps/gateway/resources.ts`, so whatever a release adds is created the next time you run it. It turns on read replication for each D1 database, so reads are served near whoever makes them.
3. **Container images.** It copies this release's engine and runner images from GitHub's registry into your account's Cloudflare registry, and pins them by digest ([below](#container-images)).
4. **Secrets.** It generates the ones that don't exist yet: the gateway–engine secret, the key that signs sign-in, the keys that sign CI job tokens, the Web Push key pair ([Push notifications](push.md)), and the one-time first-admin claim. Each value is kept in [the secrets folder](#the-secrets-folder) before it's uploaded, and the sign-in providers' credentials come from it too, and reaches Cloudflare as a Worker secret, never as a plain variable.
5. **The instance file.** It writes your instance's names, ids and image digests to `.cloudflare/selfhost/<hostname>/instance.json` (one per instance; gitignored, rewritten every run; don't edit it). Both Workers' `cloudflare.config.ts` read it, and it builds the web UI for your instance.
6. **Deploys** the gateway Worker, with its Durable Objects and containers, then the web UI Worker, with `cf deploy`.
7. **Migrates.** It asks the deployed gateway to bring every database's schema up to date, and to fill the D1 read copies, and it waits until they're complete before it reports success. Until then, lists and searches could show partial results.
8. **Prints** your instance's URL and the **first-admin claim link**.

```
  githost: https://git.example.com

  Claim the first administrator account (one use; anyone with this link can claim it):
  https://git.example.com/signin/claim?code=…
```

Open the link and sign in. That account is the instance's administrator: it can create users, agents, organizations and repositories, and it sets who may join. Run `pnpm selfhost --new-claim` if you lose the link before using it. Once someone has claimed the instance, claim links stop working.

The first run takes a few minutes. A new custom domain needs a minute or two for its DNS record and certificate, and the command waits for it.

### Settings

`githost.config.jsonc` holds the instance's choices. Edit it and rerun `pnpm selfhost` to apply them.

| Setting              | Flag             | What it is                                                                                                                                                                                     |
| -------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`               | `--host`         | The hostname. Git URLs (`https://<host>/<owner>/<repo>.git`), the web UI and sign-in callbacks all derive from it.                                                                             |
| `accountId`          | `--account`      | The Cloudflare account.                                                                                                                                                                        |
| `prefix`             | `--prefix`       | The name prefix for Workers, D1, R2 and queues (default `githost`). A second instance in the same account, such as a staging one, needs its own prefix and its own config file (`--config`).   |
| `images.from`        | `--images`       | `prebuilt` (default): CI's images. `docker`: build them on your machine with Docker, for a modified engine or runner.                                                                          |
| `images.source`      | `--image-source` | Where prebuilt images come from (default `ghcr.io/c9r`). If you deploy a fork, point this at your fork's owner, after its own Actions have built them.                                         |
| `signin`             |                  | Sign-in providers (below).                                                                                                                                                                     |
| `push.subject`       |                  | A `mailto:` or `https:` address where the browser vendors' push services can reach whoever runs the instance ([Push notifications](push.md)). Default: the instance's origin.                  |
| `acceptance`         | `--acceptance`   | Turns on the `/acceptance/*` administration interface used by githost's test battery, and prints its token once. Off by default. Without it, those routes answer 404.                          |
| `rateLimitNamespace` |                  | The anonymous rate limiter's `namespace_id` (default 1001). It must be unique in the account.                                                                                                  |
| `sourceRepo`         |                  | The repository the docs pages link to as their source and for "Suggest a change", such as your fork's `https://github.com/<you>/githost` (default githost's upstream).                         |
| `hooks`              |                  | Push hooks (a repository's `.githost/register.ts`): on unless `false`. They run in Dynamic Workers, billed per use ([Deploying](deploy.md#push-hooks-run-in-the-worker-loader-on-by-default)). |
| `vars`               |                  | The gateway's optional settings, such as `PLANS` ([Deploying](deploy.md#optional-settings)).                                                                                                   |
| `eventShards`        |                  | No longer used: githost's queues aren't sharded. An instance that had it set drains its shard queues on the next deploy, then you remove it ([Upgrading](upgrading.md#event-shards)).          |

## Rotating secrets

```sh
pnpm selfhost --rotate INTERNAL_SECRET
```

`--rotate` replaces the secrets it names with new random values in the same run, and leaves the rest as they are. You can repeat it (`--rotate INTERNAL_SECRET --rotate AUTH_SECRET`). It works for the secrets `pnpm selfhost` generates:

| Secret             | What rotating it does                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INTERNAL_SECRET`  | The gateway's own secret. The engine's and the CI runner's credentials are derived from it, so they rotate too; neither ever holds it. Rotate it if it may have leaked.                                        |
| `AUTH_SECRET`      | Signs the short-lived sign-in flow. Anyone in the middle of signing in starts again. Sessions stay.                                                                                                            |
| `JOB_TOKEN_KEYS`   | Signs CI jobs' `GITHUB_TOKEN`s. The old keys are replaced, not kept beside the new ones, so jobs running at that moment lose their token. Rotate it when no jobs are running.                                  |
| `VAPID_KEYS`       | The Web Push key pair. Every subscribed device stops getting notifications until its owner turns them on again in Settings › Notifications, and the command says so. Rotate it only if the private key leaked. |
| `ADMIN_CLAIM`      | The first-admin claim (the same as `--new-claim`).                                                                                                                                                             |
| `ACCEPTANCE_TOKEN` | The acceptance interface's token, when it's on. The new one is kept in `githost-gateway.prod.env`; the command names the file and doesn't print the value.                                                     |

Each rotated value replaces the old one in [the secrets folder](#the-secrets-folder).

A sign-in provider's client secret comes from the provider. Generate a new one there, replace it in the secrets folder's `githost-auth.prod.env`, and run `pnpm selfhost` again: every run sets the providers' credentials from that file ([Sign-in](signin.md)).

## The secrets folder

Cloudflare never hands a secret back, so `pnpm selfhost` keeps every value it generates in a folder on your machine, outside the checkout: `~/.config/githost/secrets/` (or under `$XDG_CONFIG_HOME`), or wherever `--secrets-dir` says. The folder holds one env file per Worker per environment, `NAME=value` lines:

| File                       | What it is                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `githost-auth.prod.env`    | The sign-in providers' client IDs and secrets, which you write ([Sign-in](signin.md)). `githost-auth.dev.env` holds the development apps' for local runs. |
| `githost-gateway.prod.env` | The keys `pnpm selfhost` makes for the gateway, written before the deploy that uploads them, so a run that stops partway loses nothing.                   |
| `google-oauth-prod.json`   | Google's downloaded client, if you keep it here. Nothing reads it.                                                                                        |

It never deletes a value, and it never prints one. The folder is readable only by you (mode 700, its files 600), and `pnpm selfhost` refuses a folder inside the checkout, so no commit or copy of the checkout carries it. Its README, which `pnpm selfhost` keeps current, lists each file, what it is, and what reads it. `--dry-run` with `--secrets-dir` reads that folder and writes nothing to it.

On disk, a secret value is only ever in this folder, and in a temporary file only you can read, which carries one run's uploads to `cf deploy` and is removed as soon as the deploy ends.

Some of these can't be remade without loss: `AUTH_SECRET` signs every session, and `VAPID_KEYS` is what push subscriptions were made with. Keep the folder, or a copy in a password manager, **apart from the instance's backups** ([Backups](backup.md)): a backup that carries its own keys protects nothing. To run `pnpm selfhost` from another machine, copy the folder there.

The gateway's secrets are declared in its `cloudflare.config.ts` (from `apps/gateway/resources.ts`), so a deploy fails, naming them, if any it declares is neither set on the Worker nor given. `pnpm selfhost` declares exactly the ones the Worker has and the ones it sets in that run.

## Container images

The engine (git packing, merges, repacks) and the CI runner run as Cloudflare Containers. A container deployed this way runs only an image from the account's own Cloudflare registry, pinned by digest (Cloudflare's [image management](https://developers.cloudflare.com/containers/platform-details/image-management/) docs). It can't pull from Docker Hub or GitHub's registry directly. So:

- **GitHub Actions builds the images** ([.github/workflows/images.yml](../../.github/workflows/images.yml)) for `linux/amd64` and publishes them to `ghcr.io/c9r/githost-engine` and `githost-runner`.
- Each image is tagged `src-<hash>`, a hash of everything its Dockerfile copies at that commit. A commit that doesn't change the engine reuses the engine image built before it, and the image you deploy always matches the code you deploy.
- **`pnpm selfhost` copies** the image matching your checkout into your account's registry over the registry protocol, with short-lived credentials from `cf containers registries credentials generate`, and pins it by digest. You need no Docker and no GitHub account.

**Private images.** A package in GitHub's registry is private until its owner makes it public. `pnpm selfhost` can still pull it, with a GitHub token that may read it:

1. Push this repository to a GitHub repository of your own, and let its **images** workflow run (Actions tab). It runs on every push to `main` that changes what the images are built from, and you can start it by hand (**Run workflow**). The packages it publishes, `ghcr.io/<owner>/githost-engine` and `githost-runner`, are private.
2. Create a [personal access token (classic)](https://github.com/settings/tokens/new) with only the **read:packages** scope, as a user who can see those packages. GitHub's registry doesn't take fine-grained tokens.
3. Run setup with it in the environment, for that run only:

   ```sh
   GITHOST_GHCR_USER=<your GitHub user> GITHOST_GHCR_TOKEN=ghp_... pnpm selfhost --image-source ghcr.io/<owner>
   ```

   The token goes only to GitHub's registry, to get a pull token for the two packages, and it's never written anywhere. `GITHOST_GHCR_USER` is the GitHub user the token belongs to; a token without it stops the run. Once the images are in your Cloudflare registry, they stay there: later runs need the token only when an image changed.

**Without a token.** `pnpm selfhost` pulls the images anonymously, which works once the packages are public. When an image can't be read that way and Docker is running (Docker Desktop or OrbStack), it leaves that image to the deploy, which builds it from its Dockerfile for `linux/amd64`. That takes a while the first time, and on Apple silicon longer still, under emulation. With neither, it stops at this step and names both ways on.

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

`--dry-run` runs every step with the real `cf`, pointed at a local stand-in for Cloudflare's API that records what it would create (scripts/selfhost/dry-api.ts), and a local stand-in registry for the image copy. It builds both Workers for the pretend instance and checks each with `cf deploy --dry-run`. Nothing is created or uploaded, and no Cloudflare login is needed. The pretend account persists in `.cloudflare/selfhost-dry-run.json`, its secrets folder beside it, so a second dry run shows what a rerun does: nothing new. githost's gate runs this on every change (`tests/selfhost/run.ts`).

## After your first deploy

The dry run and githost's gate check everything that doesn't need a Cloudflare account. These are the things only your own account can show, worth watching on your first deploy:

- **`cf` against a real account:** creating D1 databases, the bucket, lifecycle rules and queues, and the error codes `pnpm selfhost` reads as "doesn't exist" (`[7404]`, `[10006]`, `[10007]`, `[11000]`) and "R2 isn't enabled" (`[10042]`).
- **The API token permissions** [listed above](#the-api-token), if you deploy with a token rather than the `githost` profile, as the minimum that works: Cloudflare doesn't document what containers and the registry credentials need, nor whether a custom domain needs DNS Edit and Zone Read beyond Workers Routes Edit. To find out, a later token can leave those two rows out, and the next run shows whether anything fails.
- **The image copy:** that GitHub's registry hands a pull token for a private package to a classic `read:packages` token sent as Basic credentials to its token endpoint (and serves public packages anonymously), and that Cloudflare's registry accepts the copy (monolithic blob uploads, the manifest type) and runs the result. Until the images are published publicly, a token is needed ([Container images](#container-images)).
- **The images themselves,** if you build them in your own fork: the workflow and both Dockerfiles.
- **Secrets through `cf deploy --secrets-file`** on the first deploy, and kept across later deploys that don't pass them.
- **The custom domain** coming up, and the wait for it before migrating.
- **The CI sandbox in a Container:** whether bubblewrap starts inside a Cloudflare Container (it needs user namespaces). The runner logs its isolation mode in every job's log. If bubblewrap doesn't start, CI refuses every job until the coming container-as-boundary mode lands. If it does start, that mode never triggers.
- **Rotating `INTERNAL_SECRET` with containers running:** engine and runner containers started before the rotation may hold the old credential until they stop (the engine after 2 idle minutes, the runner after 5). Watch for refused internal calls in that window.
- **Container startup** in production: the engine and runner starting from the copied images, reaching the gateway, and `git clone --depth 1` (the engine path) working.
- **Rollback** with `wrangler rollback` putting back a version whose containers and Durable Objects behave, and point-in-time recovery of D1 and Durable Objects.
- **Sign-in round-trips** with real GitHub, Google and OIDC providers, beyond the local mock.
- **What [Deploying](deploy.md) already lists:** subrequest counts against real R2, how the edge delivers a large push body, and the anonymous rate limit.

After a first deploy, run the checks in [First real deploy: a staging instance](#first-real-deploy-a-staging-instance). They work on any instance.

## First real deploy: a staging instance

A new account's first deploy is best a staging instance: the same code under its own names and hostname, with the acceptance interface on so githost's test battery can run against it. Production can go beside it in the same account later, under the default prefix. Here, the domain is `example.com` and staging answers at `staging.example.com`. Use your own.

**Before you start:**

- The account is on **Workers Paid**, and **R2 is enabled** on it (Storage & databases › R2 › Overview).
- `example.com` is a zone on the account, and its status is **Active**: its nameservers point at Cloudflare. Nothing else (no DNS record, no other Worker) uses `staging.example.com`.
- The checkout is a release (`git checkout v…`, [Install](#install)), with no uncommitted changes to tracked files.

`pnpm selfhost` checks these too, before it builds or creates anything (step 3 below, **Preflight**), but finding out now saves a run. Before the first deploy, `dig +short staging.example.com` should print nothing, and `dig +short NS example.com` should print two `*.ns.cloudflare.com` names.

- cf's `githost` profile is signed in to that account ([Sign in to Cloudflare](#sign-in-to-cloudflare)), or `CLOUDFLARE_API_TOKEN` holds [the API token](#the-api-token), scoped to that account and the `example.com` zone.
- The images can be pulled without a token, or Docker is running ([Container images](#container-images)).
- Sign-in: staging has OAuth apps of its own, never production's: a Google client and a GitHub app registered with `https://staging.example.com/signin/google/callback` and `…/signin/github/callback` ([Sign-in](signin.md)), their pairs in `githost-auth.staging.env`.

With `--env staging` the run reads only `githost-auth.staging.env` and keeps staging's keys in `githost-gateway.staging.env`, with its hostname: a run that would use one environment's files for another's host stops and names the file it expected. It saves its settings in a config file of its own, `githost.staging.jsonc` (files named `githost.*.jsonc` are gitignored), so production keeps the default `githost.config.jsonc`. The rate limiter's namespace has to differ from production's (1001 by default) and from every other id in the account, or the two would share counters; 2001 here.

**1. The dry run.** This checks everything short of uploading, against a pretend account, with no Cloudflare login. It prints the names it would create, `githost-staging-gateway`, `githost-staging-web`, `githost-staging-packs`, `githost-staging-accounts` and so on, and ends with "Dry run complete".

```sh
pnpm selfhost --dry-run --config githost.staging.jsonc --host staging.example.com --prefix githost-staging --rate-limit-namespace 2001 --acceptance --env staging
```

**2. The deploy,** the same command without `--dry-run`:

```sh
pnpm selfhost --config githost.staging.jsonc --host staging.example.com --prefix githost-staging --rate-limit-namespace 2001 --acceptance --env staging
```

It runs these steps in order, each under its own heading:

- **Settings**, then **Cloudflare account**: the account holding `example.com`'s zone, through the profile, saved to `githost.staging.jsonc`.
- **Version**: the release it deploys, "(a new instance)".
- **Preflight**: the release, "R2 enabled", "staging.example.com has no DNS record of its own yet" and "example.com is on Cloudflare's nameservers". A ⚠ line is a warning and the run goes on; a ✗ stops it before anything is built, naming what to do. Fix that and rerun.
- **Building**: the WebAssembly module and the web UI, a minute or two the first time.
- **D1 databases**: `githost-staging-accounts`, with "(read replication auto)".
- **R2**: the bucket `githost-staging-packs` and its three lifecycle rules.
- **Queues**: eleven `githost-staging-*` queues.
- **Container images**: the engine and runner copied into `registry.cloudflare.com/<account>/githost-staging-{engine,runner}` and pinned by digest. The first copy moves the whole images. Later runs copy only the layers that changed.
- **Secrets**: "setting INTERNAL_SECRET, AUTH_SECRET, JOB_TOKEN_KEYS, VAPID_KEYS, SETUP_TOKEN, ADMIN_CLAIM, ACCEPTANCE_TOKEN", and "kept in" the secrets folder (`~/.config/githost/secrets/githost-gateway.staging.env`). Copy it to a password manager now.
- **Instance**: `.cloudflare/selfhost/staging.example.com/instance.json`, then the web UI built for it.
- **Deploy**: three `cf deploy` runs on the first deploy (the gateway without the web binding, the web UI, then the gateway again). The container deploys take the longest.
- **Migrations**: it waits for `https://staging.example.com` to answer while the custom domain gets its DNS record and certificate, a minute or two and at most five. Then it syncs until "pending: 0".
- **The summary**: the URL, the **claim link** (shown once), and where the new **`ACCEPTANCE_TOKEN`** is kept: `githost-gateway.staging.env` in the secrets folder.
- **Checks**: the checks below that need no browser, run against the new instance, ending in a summary to paste anywhere: it holds no secrets.

If a step fails, fix what it names and run the same command again. It picks up where it stopped and creates nothing twice.

**3. The checks.** The deploy ends with them; to run them again on their own:

```sh
pnpm selfhost:check --host staging.example.com --env staging
```

It reads `ACCEPTANCE_TOKEN` from `githost-gateway.staging.env`, makes an agent and repositories of its own, and prints pass or fail for each check, with times, subrequest counts and any failure's output, never a secret. `--no-large` skips the 90 MB and 110 MB pushes; `--no-battery` skips the battery. What follows is what it checks, and how to check each by hand. For that, set these first:

```sh
export HOST=https://staging.example.com ACCEPTANCE_TOKEN=<ACCEPTANCE_TOKEN from githost-gateway.staging.env>
```

- **Health:** `curl -sS $HOST/healthz` answers `ok`.
- **The battery:** githost's stand-in for the acceptance battery, run from the repository against the deployed URL. `BATTERY_STRICT=1` honors the 100 MB request cap of a Free or Pro zone (its one over-cap push is skipped, and the large repository arrives through the import API instead). `BATTERY_LOCK=0` skips a lock that only githost's own test machines use. It ends with every check passing.

  ```sh
  BATTERY_URL=$HOST BATTERY_STRICT=1 BATTERY_LOCK=0 node tests/battery/run.ts
  ```

  The owner's own battery takes the same URL and token.

- **The engine:** in a repository the battery left behind, or one you create through `/acceptance/repos`, run `git clone --depth 1`. Shallow clones are served by the engine container, so this proves the container starts from the copied image and reaches the gateway. The first one waits a few seconds for the container to start.
- **The subrequest budget:** every gateway response carries `x-githost-subrequests`, the number of subrequests that request made. Production enforces the limit, local development doesn't. Look at it on a clone, a push and a page:

  ```sh
  curl -sS -o /dev/null -D - -u <agent>:<token> "$HOST/<owner>/<repo>.git/info/refs?service=git-upload-pack" | grep -i x-githost-subrequests
  ```

  It should be a small number on every request, and it shouldn't grow with the repository's size or history. The gateway holds itself to a budget of 16, well under Cloudflare's limit (`src/budget.ts`). Also run `pnpm exec cf observability tail --worker githost-staging-gateway` in `apps/gateway` during the battery. A "subrequest budget exceeded" line, or Cloudflare's own "Too many subrequests", is a bug, so report it.

- **CI isolation:** claim the instance (the claim link), create a repository, and push a workflow with one job and one step:

  ```yaml
  on: push
  jobs:
    probe:
      runs-on: ubuntu-latest
      steps:
        - run: id -u; cat /proc/1/environ; ls /data
  ```

  The job log's first lines include `Sandbox:`, which says what isolates the job: bubblewrap, or the container itself where bubblewrap can't start ([CI and workflows](../using/ci.md), _Isolation_). With the container as the boundary, the job runs as its own user, so `id -u` prints 20000 or more. In either case `cat /proc/1/environ` and `ls /data` must both fail: a job can read neither the runner's environment nor its data. If either succeeds, CI isn't isolated, so turn it off and report it. If every run fails with "No sandbox on this runner", see [Troubleshooting](../using/troubleshooting.md#running-your-own-instance).

- **Rerun:** the same command again (the config file remembers the host, prefix and namespace; `--env` is given each time). This creates nothing and replaces only the setup token, which is what every upgrade looks like.

Then work through [After your first deploy](#after-your-first-deploy), and write down what you find.

**Next:** [Sign-in](signin.md), so users can sign in to the instance you just started.
