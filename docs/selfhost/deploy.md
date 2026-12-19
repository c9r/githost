---
title: Deploying
description: "Deploying githost to your own Cloudflare account with pnpm selfhost, step by step; then what an instance runs, what limits it, what it costs, and plans and billing."
order: 7
---

# Deploying

`pnpm selfhost` deploys githost to a Cloudflare account of yours, as one instance under one
hostname. It creates what the instance needs (D1 databases, R2 buckets, KV namespaces, queues, an
API token for R2), builds and pushes the container images the account doesn't have yet, makes the
instance's keys, and deploys the eight Workers. `pnpm selfhost --plan` does every read and builds
every Worker, and creates and uploads nothing.

This page is the steps, then reference: the command's flags, what an instance runs, its limits and
cost, and plans and billing.

## What you need

- **Node 24.15 or later.**
- **pnpm 12.29.0**, through corepack, which reads the version from `package.json`. Node 24 has
  corepack; from Node 25 it doesn't, so install it first with `npm install --global corepack`.
  Any pnpm 12.29.0 already on your `PATH` does as well, in place of corepack, which helps where
  npm's global folder isn't yours to write (Homebrew's, say).
- **Rust, stable, with the `wasm32-unknown-unknown` target.** Install it with
  [rustup](https://rustup.rs), then `rustup target add wasm32-unknown-unknown`. `cargo` has to be on
  your `PATH` before `pnpm install`, which runs `cargo fetch`. The deploy builds two WebAssembly
  modules for the `git` and `repo` Workers with it; nothing else of githost's Rust is built on your
  machine.
- **Docker, running, with buildx** (`docker info` and `docker buildx version` both work), able to
  build `linux/amd64` images. On an ARM machine that's emulation, which Docker Desktop has. The
  deploy builds three images (the git engine, the workflow runner, and agents' containers) and pushes
  them to your account's Cloudflare registry. It builds an image only when the registry doesn't
  have it yet for the source it's made from, so the first deploy builds all three and later ones
  only what changed. The images are the account's, not the instance's: every instance in the
  account shares one repository for each, `githost-<key>`, tagged by a hash of its sources, so a
  second instance at the same commit builds nothing. Their base images come from Docker Hub; no other
  registry or token is needed.
- **A Cloudflare account on the Workers Paid plan** (Containers need it), with R2 enabled (the R2
  page in the dashboard, once).
- **A domain that's a zone on that account**, active on Cloudflare's nameservers. The instance
  answers at a hostname in it, `<host>`, and at `www.<host>`, `api.<host>` and `mcp.<host>`. None of
  the four may have a DNS record yet: a first deploy that would replace one stops and names it.
- **A few GB of disk** for the checkout, its packages, the Rust toolchain and build, and more for
  Docker's images and build cache.

## Steps

1. **Clone githost.**

   ```sh
   git clone https://githost.ai/githost/githost.git
   cd githost
   ```

2. **Install pnpm and the packages.**

   ```sh
   corepack enable pnpm
   pnpm install --frozen-lockfile
   ```

   If `corepack enable` can't write to Node's directory, give it one on your `PATH`:
   `corepack enable --install-directory ~/bin pnpm`. Don't run `pnpm build`: it builds the native
   engine and runner, which a deploy doesn't use (they ship as images), and takes a long time.

3. **Sign `cf` in to your account,** in the auth profile `pnpm selfhost` uses, `githost`:

   ```sh
   pnpm exec cf auth create githost
   ```

   It opens a browser to sign in. Every `pnpm selfhost` call goes through this profile, which keeps
   githost's sign-in apart from any other `cf` or `wrangler` login. To use another profile, set
   `CLOUDFLARE_AUTH_PROFILE` to its name.

4. **Register at least one sign-in provider,** and put its client id and secret in the secrets
   folder. `pnpm selfhost`, even with `--plan`, stops without one: an instance nobody can sign in to
   can't be claimed. [Sign-in](signin.md#registering-githost-with-each-provider) has the steps for
   GitHub, Google and OpenID Connect providers. The callback URL is
   `https://<host>/signin/github/callback` (or `google`, `oidc`). For GitHub:

   ```sh
   mkdir -p -m 700 ~/.config/githost/secrets
   cat > ~/.config/githost/secrets/githost-auth.prod.env <<'END'
   GITHUB_CLIENT_ID=…
   GITHUB_CLIENT_SECRET=…
   END
   chmod 600 ~/.config/githost/secrets/githost-auth.prod.env
   ```

   The folder is `$XDG_CONFIG_HOME/githost/secrets` when `XDG_CONFIG_HOME` is set, or the one
   `--secrets-dir` names. It can't be inside the checkout.

   An OpenID Connect provider also needs its issuer, which isn't a secret: set `signin.oidc.issuer`
   (and `signin.oidc.name` for the button) in `githost.config.jsonc`, as
   [Sign-in](signin.md) says.

5. **Check everything with a plan.** Choose the hostname and a prefix for the instance's resource
   and Worker names (lowercase letters, digits and dashes, starting with a letter):

   ```sh
   pnpm selfhost --plan --host git.example.com --prefix gh
   ```

   It reads the account (the zone holding the host, then each database, bucket, namespace, queue and
   image), says what a deploy would create, writes the instance file it would deploy with
   (`.cloudflare/selfhost-system-plan/<host>/instance.json`, with placeholder ids for what doesn't
   exist yet), and builds the WebAssembly modules and then every Worker for production. On an
   instance that's already deployed, it then checks that Cloudflare will accept each Worker's upload
   over what's live ([upgrading.md](upgrading.md#durable-object-classes)). It ends with "Plan
   complete". If an image isn't in the registry yet and this machine couldn't build it (Docker
   not running, no buildx, or uncommitted changes to what it's made from), the plan fails after the
   builds and says why. The first run takes some minutes, most of it the WebAssembly build.

6. **Deploy.**

   ```sh
   pnpm selfhost --host git.example.com --prefix gh --env prod
   ```

   The same steps as the plan, now creating what's missing. The first deploy builds the three
   images, which can take a long time, longest under emulation. Then it keeps the instance's keys
   and its own values in the secrets folder (`githost-system.prod.env`; keep a copy: a new key
   can't open what the old one sealed), applies the D1 migrations, deploys the Workers leaves first,
   and checks that every Worker serves this commit. A busy Durable Object can keep running the
   earlier code for minutes after that, so it then asks `https://<host>/healthz/version?tenant=<id>`
   for each organization's Tenant (up to 10), every 15 seconds, until web and each Tenant answer
   with this commit, and stops with the ones still behind if that takes more than 10 minutes. The
   migrations print `Using fallback value in non-interactive context: yes` for each database;
   that's `cf` answering its own question, and harmless. If a run is cut off partway, run it again: it finds what the first made and carries on.

   A new hostname's certificate can take some minutes to be issued. Until it is, that hostname
   fails the TLS handshake (`sslv3 alert handshake failure`, or the browser's equivalent) rather
   than answering with an error page; `<host>` itself may answer while `api.`, `www.` and `mcp.`
   still fail. Wait and try again.

7. **Claim the administrator account.** The deploy ends with a one-time link,
   `https://<host>/join/claim?code=…`. Open it and sign in with the provider from step 4: that
   account becomes the instance's administrator. Anyone with the link can claim it, once. The code
   is `ADMIN_CLAIM` in `githost-system.prod.env` if you need the link again before it's used.

8. **Choose who may join,** at **Settings → Instance sign-in**: invite only (the default), people
   with an address at your domains, or anyone. Add or change providers as [Sign-in](signin.md) says,
   and rerun step 6 to apply them.

To see it work, make a repository (**New repository**, [Repositories](../using/repositories.md)),
make a token at **Settings → Tokens** ([Access](../using/access.md); a token is git's password), and
push to it and clone it back.

Rerunning step 6 deploys the checkout as it is, with the keys it kept. It assumes nothing about what
the instance ran before: [Upgrading](upgrading.md) says what that means for storage.

### What isn't there yet

- **Removing an instance** is one command too ([below](#removing-an-instance)).

## Removing an instance

```sh
pnpm selfhost --remove --host git.example.com --prefix gh
```

lists everything the instance has in the account and removes nothing. To remove it, name the prefix
again:

```sh
pnpm selfhost --remove --host git.example.com --prefix gh --confirm gh
```

This deletes every repository, account and setting the instance holds. Nothing brings them back
except a [backup](backup.md). It removes the Workers (their custom domains and DNS records go with
them), the container applications, the queues, the D1 databases, the KV namespaces, the instance's
R2 buckets (emptied first, since R2 won't delete a bucket that holds anything) and the R2 API token.
The account's backups bucket, `githost-backups`, stays: it's the way back from exactly this. It needs
neither the secrets folder nor the settings file: `--host` only finds the account. If Cloudflare
refuses something, it says what's still there, and the same command picks up where it stopped.

engine and api bind each other, and Cloudflare refuses to delete either of two Workers bound to each other.
So before deleting anything, removal uploads engine once more without its api binding. It builds it from the
instance file the last deploy from the same checkout wrote, under `.cloudflare/selfhost-system/<host>/`. Without
that file it says so and relies on the delete's own force flag, which Cloudflare says deletes a Worker even
when others bind it.

On a fresh instance the deploy does the reverse. engine goes up first without the api binding, then api, then
engine again with it.

Another instance in the same account keeps everything, even one whose prefix begins with this one's
(`gh-test` beside `gh`). What an older release of this instance made under its prefix, such as a
queue that was since folded into another, goes too.

The instance's secrets folder files (`githost-system.<env>.env` holds its keys) are yours to delete
once you no longer need what they open.

The container images stay: they're the account's, shared by every instance in it
([What you need](#what-you-need)). When no instance uses a tag any more, delete it by its exact tag:

```sh
pnpm exec cf containers images delete githost-<key>:<tag> --force
```

## `pnpm selfhost`'s flags

| Flag                       | What                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--host <hostname>`        | Required. The instance's hostname, in a zone on the account.                                                                                                                                                 |
| `--prefix <name>`          | Required. Names its Workers (`<prefix>-web`, …) and resources (`<prefix>-packs`, …).                                                                                                                         |
| `--env prod`               | `prod` (the default) or `staging`: which files in the secrets folder it reads and keeps, `githost-auth.<env>.env` (sign-in providers, and Stripe's secrets if billing is on) and `githost-system.<env>.env`. |
| `--plan`                   | Read, build and say; create and upload nothing.                                                                                                                                                              |
| `--secrets-dir <dir>`      | The secrets folder, outside the checkout. Default `~/.config/githost/secrets`.                                                                                                                               |
| `--config <file>`          | The settings file. Default `githost.config.jsonc` at the checkout's root (gitignored; optional).                                                                                                             |
| `--namespace <n>`          | The first of eight rate limiters' namespace ids, `n` to `n+7`. Default 3001. Two instances in one account need different ones.                                                                               |
| `--rotate-key <ring>`      | Takes the next step of a signing key's rotation ([below](#rotating-a-signing-key)).                                                                                                                          |
| `--acceptance`             | Also makes `ACCEPTANCE_TOKEN`, which githost's own acceptance tests use.                                                                                                                                     |
| `--remove`                 | Lists the instance's Workers and resources; with `--confirm <prefix>`, deletes them ([above](#removing-an-instance)).                                                                                        |
| `--confirm <prefix>`       | With `--remove`, the prefix again: deletes what it lists.                                                                                                                                                    |
| `--backup <dir>`           | A backup taken with `pnpm backup backup <dir>` in the last 24 hours, which the deploy checks and names as its way back ([below](#before-a-deploy-a-recent-backup)).                                          |
| `--ref <branch or commit>` | Deploys that branch or commit instead of the checkout's, from a worktree of it, by its own script ([below](#an-urgent-fix-from-its-own-branch)).                                                             |
| `--only <worker>`          | With `--keep-live`: deploys one Worker (`repo` or `gh-repo`) and leaves the others as they are ([below](#an-urgent-fix-from-its-own-branch)).                                                                |

`githost.config.jsonc` holds the settings that aren't secrets: `signin` ([Sign-in](signin.md)),
`vars` (Worker settings by name, such as `PLANS`; each goes to the Workers that declare it),
`checkRepo` (a repository each deploy pushes to, [below](#pushes-checked)), and
`accountId`, which makes a run stop if the host's zone is on another account.

## Before a deploy: a recent backup

Before it uploads anything over a live instance, the deploy looks for a whole backup taken in the last
24 hours. It doesn't require one: with none, or one that won't do, it warns at the start and again
under "Done", and goes on. Taking one first is your call. Putting the earlier version back needs no
backup, but without one a deploy that damages or drops stored data has no way back.

The way back from that is to deploy the version the backup was taken on and
[restore it](backup.md#restore-a-whole-instance), so a backup of an earlier version still counts,
only an older one. The deploy prints the backup it found, with its version and age, at the start and
again under "Done". An instance with no Worker live yet has nothing to back up.

The backup is your own: take it with `pnpm backup backup` and an administrator's token, and name its
directory with `--backup`:

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup backup ./backups
pnpm selfhost --host git.example.com … --backup ./backups
```

The deploy reads `backups/backup.json` and counts the backup if it was taken from this host in the
last 24 hours and has the accounts, and if every repository's files still match what the export
recorded. Running it on a schedule (cron, a CI job) keeps a recent one at hand.

Without `--backup`, the deploy looks for one in an R2 bucket, `githost-backups/<host>/index.json`,
which lists backups by the version that took them (its 12-hex tag, or the full commit), whether
they were verified, and how many failed. That's where the instance's own scheduled backup writes
([backup.md](backup.md#scheduled-backups)), and where githost.ai keeps its own.

**What "failed" means.** A backup exports each repository on its own. One whose export failed
(the error is in the backup's `backup.json`, under `failed`, with the repository's name) isn't in
it, and every other repository is. So a backup with failures still counts: the deploy takes the
newest verified one from the last 24 hours, whatever failed in it, and says what it holds, as
`78 of 79 repositories, 1 failed`, and names where the failures are listed. Read the count:
a failed scratch repository is nothing to wait for, and a failed repository people depend on is a
reason to take another backup first.
`pnpm backup download` does the same: it brings back the newest verified backup, not an older
one without failures, and says what that backup lacks.

## Scripted clients

Cloudflare's Browser Integrity Check refuses some scripted clients (Python's urllib, for one) before
githost sees the request. githost is an API and git host and limits each address and credential itself,
so every deploy turns the zone's Browser Integrity Check off, and its end checks that a request with
urllib's User-Agent reaches `/api/instance`. Turning it back on in the dashboard lasts until the next deploy.

## Sign-in, guarded

A deploy run where git holds a credential for the instance (the deploying agent's own) asks
`GET /api/v3/user` with that token after each Worker's upload, and then three sealed calls, each through a Worker that checks
seals: MCP `whoami`, MCP `read_file` of githost/program and `git ls-remote` of it. A Worker given another key set refuses seals
("The seal's signature doesn't verify") while `/api/v3/user` still answers, as one deploy did on 2026-12-17. githost/program
is public, so these calls test seal checking where the caller's requests carry a seal (an agent on githost.ai, whose
container attaches one to every request: a seal that's present is checked, even on a public repository). Deploying from
a laptop, they check the token instead, which is still worth asking. Then it asks every 15 seconds for
six minutes, the time Durable Objects take to adopt new code. A 429 (the instance limiting requests) says
nothing about sign-in, so it counts neither way. After eight in a row, the guard stops, says sign-in is unchecked,
and leaves it to you. Any other answer than 200 counts as a failure, so the fault of 2026-12-17, when every
token answered 404, still rolls back. The token has to work before anything is uploaded. If it's already refused
(an account in trouble), the deploy says so and goes on unguarded, rather than blaming the deploy for it. One account in trouble (suspended, its
token revoked) answers just as every account did on December 17. To tell them apart, give the deploy a second
account's token as a witness, in `GITHOST_GUARD_WITNESS`. When the deploying account fails but the witness signs in,
the failure counts neither way, and the deploy goes on. **Without a witness, one account's fault during the deploy
rolls back a deploy that broke nothing.** The deploy says which it has. If two
asks in a row fail, the Workers
it uploaded go back to the version they served before, the last uploaded first, with their
objects reset at once. The deploy then stops and says why.

**A Worker stays on the new version when the one before couldn't follow its data.** A Durable Object
migrates as soon as it wakes on the new code, and nothing undoes that, so going back would run the
earlier code on data it doesn't expect. A Worker stays when its release has a migration that does more than
[add](#the-way-back-stops-at-the-newest-one-way-migration), or when the commit it served before can't be
read. One in a package the Workers share keeps them all. The deploy names those Workers before it uploads
anything, and again when it leaves them.

With some Workers back and some not, the deploy asks for sign-in once more. If it works, deploy a fix soon so
every Worker is on one version. If it doesn't, the output says `SIGN-IN IS STILL BROKEN` and the deploy fails:
**nobody may be able to sign in until you deploy a commit that mends it.** The deploy can't tell anyone
else, because the instance it would tell them through is the one that's broken. So whoever runs a deploy
should read how it ended, and have a way to reach whoever can help that doesn't need the instance.

Each Worker goes back to the version it served just before the deploy, so after a deploy that went out Worker by
Worker from different commits, each goes back to its own. Code that goes back may show what newer code keeps
private, and may store again what a newer migration cleared out. A migration never runs twice, so the next deploy
won't clear it again. Tell whoever answers for the instance as soon as anything has gone back.

The check reads each migration's SQL. A migration written as code, an entry in an aspect's `*-sql.ts` list
with a `run` in place of `sql`, can do anything and nothing reads it. So every new one counts as one-way,
named `<file>#<aspect>/<version>-<name>`, until someone has judged it and listed it in
`config/rollback-floor.ts`'s `readable`.

Whether going back on the engine Worker also returns its Containers to their earlier images is unverified: a version carries its images, but no rollback has run yet to show it. After one, compare the engine's image digests.

### Pushes, checked

Sign-in can work while pushes fail, so give every deploy a scratch repository to push to. Make one on
the instance that the deploying agent can push to and nothing else uses, since the deploy forces
branches there, and name it in `githost.config.jsonc`:

```jsonc
{ "checkRepo": "acme/deploy-check" }
```

`--check-repo acme/deploy-check` names it for one run. The deploy then:

1. pushes once before it uploads anything, and says if that already fails;
2. pushes every 10 seconds through the changeover, small and large, and says which failed;
3. at the end, pushes, asks MCP's `whoami` and writes a commit through MCP, until all three pass.

If they don't pass within 10 minutes, the deploy fails. **It's live by then, and nothing is rolled
back**: a fault in the scratch repository alone would look the same. The message says what to do next:

- **The push worked before the upload:** this deploy most likely broke it. Go back with the commands
  it prints, then look for the cause. It names any Worker they don't cover, one that served two versions
  when the deploy began or wasn't live, and how to see what it served before: settle those first, or
  the instance is left on two versions.
- **The push already failed before the upload:** it may not be this deploy. Push to another repository by hand
  before changing anything.
- **Nothing was tried before the upload** (`--resume`, or only MCP fails): try it by hand on another
  repository. Go back only if it fails there too.

Going back runs the earlier code on the tables this deploy made. Don't when one of its migrations
dropped or rewrote what the earlier code reads: fix forward instead.

`--resume` runs the last step again without deploying. With no check repository, the deploy says that
nothing checked that a push works. The check pushes as an agent, so it can't see a fault that only
people's pushes meet.

### The deploy's record

At its end a deploy tells the instance what it did, `POST /api/admin/instance/deploy`, which site
administrators see on Home: held, or rolled back and why. A deploy that stopped partway, on two
versions, is recorded as rolled back with "Stopped partway: …", since that's the case an
administrator most needs to hear about. The deploying agent's token must be a site administrator's;
any other is told so in one line, and the deploy goes on. Recording never fails a deploy. A
rollback to code from before the route existed (githost main 4b926f8e5) answers 404, and the line
says so: the record is lost, and the deploy's own output is what remains.

### The deploy on a repository

To let everyone who can read a repository see what's running and since when, name it in
`githost.config.jsonc`, or for one run with `--deploys-repo`:

```jsonc
{ "deploysRepo": "acme/site" }
```

It has to be on the instance, and hold the commits you deploy. Each deploy then shows there as a
[deployment](../api/deployments.md) to `production` (`staging` with `--env staging`). It begins just before the
deploy changes anything live, so a plan, or a deploy refused before that, leaves none. It ends as one of:

- **`success`:** live, and sign-in held. The description says whether a push was checked too
  ([above](#pushes-checked)). The deployment before it becomes `inactive`. A deploy of one Worker
  (`--only`) leaves that one active beside it, since the other Workers are still on it.
- **`failure`:** rolled back, naming any Worker that stayed on the new commit; or stopped partway; or live,
  with a check after it that didn't pass. The description says which. The deployment before it stays active, even
  when the new commit is the one that's live.
- **`error`:** stopped before any Worker was uploaded.

It's made with git's own credential for the instance, which needs write access to that repository: for a token
with chosen permissions, or an agent, `deployments: write`. Whoever answers for the agent can add that
to its grant. What can't be recorded is a line of output, and never
fails the deploy. If the start can't be recorded, because the commit hasn't reached the repository yet, say, the
whole is recorded at the end. A deploy that's killed stays `in_progress` until `--resume` ends it.
If the repository is public, so is all of this: the commit, the Workers' names and how it ended.

### When the deploying machine is cut

The guard runs in the deploy, so a deploy run where its own uploads can stop it (an agent's
container, as on 2026-12-17 at 07:30) loses the guard in the window it exists for. From a checkout of
the same commit, `--resume` finishes it:

```sh
pnpm selfhost --resume --host git.example.com --prefix gh [--account ID --zone-id ID]
```

It keeps no record of its own: a record written just before the upload can be lost in the same cut.
It reads Cloudflare's instead. Each Worker's deployments say which version serves now, which commit it
carries, when it went live and what served before. If every Worker is on the commit, `--resume` guards
sign-in for the rest of the six minutes after the last upload, at least one ask, and rolls every
Worker back to its earlier version if sign-in fails. If some aren't, it asks once. On a failure it rolls
back what was uploaded; otherwise it says which Workers to finish by running the deploy again, which
uploads every Worker and guards from the start. Once sign-in has held, it runs the push check above.

### The way back stops at the newest one-way migration

A migration only adds when all it does is make tables, views, indexes, columns, or triggers that refuse nothing,
put rows in tables it made itself, fill columns it added itself, or index them uniquely when they have no default (earlier code
never reads them, and leaves them at their default or NULL, which never collides), or only reads (a bare `SELECT`) or sets a full-text index's option
(`INSERT INTO t(t, rank) VALUES ('pgsz', …)`). Code from before it runs on as it did. What it doesn't do is keep those new columns up to date, so a
value such as a count can be stale once the Workers come forward again. Any other is one-way: it drops or
renames something, or changes, deletes or adds rows in a table that was there. Once a release has applied
one, Workers older than that release read data they don't expect. Going back is then only to
versions at or after it; the way past is a restore from a backup taken before it. On 2026-12-17, main
d89f05bf2 dropped the decisions tables, which made 549d5b5ae unusable as a way back even though it was the
documented target.

So every deploy, `--ref` included, refuses a commit below the floor, before it uploads
anything:

- **What's live shows most of it.** Each live Worker's version carries the commit it came from. The
  commit being deployed must contain every one-way migration that any of those commits has. A live commit that neither the
  checkout nor origin has is said loudly and left unchecked. A fix cherry-picked onto what's live counts
  by path, so main is refused until the change that carries its migration lands there too. A migration
  that does more than add but that earlier code reads as before (a rebuild with the same columns) can be listed in
  `config/rollback-floor.ts`'s `readable`, with why.
- **The rest is declared,** in `config/rollback-floor.ts`: a commit every deploy must contain. It covers
  what no live Worker shows: a one-way migration that was applied and then rolled back. Whoever
  deploys a one-way migration to githost.ai moves the floor to that commit once it has held, in a
  commit of its own on main. Another instance's floor is its own: one that deploys only main never goes
  below it.

deploy-guard's own rollback goes back only to what was live just before, which is never below either.
Before rolling back by hand, find the newest one-way migration between the target and what's live,
and don't go behind it. Going back by hand, take each Worker to what it served just before, which may not be one
commit for all of them, and move them together.

### An urgent fix from its own branch

A fix that can't wait for main to be deployable goes out from its own branch, Worker by Worker, while it
lands on main as usual. Make the branch from what's live (the commit `/api/instance` names), cherry-pick
the fix onto it, push it, and deploy only the Workers its change reaches:

```sh
pnpm selfhost --host githost.ai --prefix gh --keep-live --keep-images \
  --ref proposal/you/fix-on-live --only repo [--account ID --zone-id ID]
```

- **`--ref`** fetches the branch from origin (or takes a commit), checks it holds the rollback floor,
  then runs the same command from a worktree of it,
  `.cloudflare/selfhost-ref/<commit>`, kept so the same command again (or `--resume`) reuses it. The
  commit's own script, Workers and resources deploy it, as from a checkout of it. The deploy record's
  version names the ref: `<commit>_only-repo_ref-proposal-you-fix-on-live`.
- **Stopping one:** Ctrl-C, or `kill` the `pnpm selfhost` you started. A `--ref` run passes the signal on to
  the worktree's run and to `cf`, and waits for them, so the deploy stops. A `kill -9` can't be passed on:
  the worktree's run ends itself once the step it's on ends, which for an image build can be minutes.
  Ctrl-Z pauses only the run you started, and the deploy carries on. A deploy stopped
  partway through an upload may leave its Workers on two versions. Run the same command again to
  finish, or `--resume` to finish the guard.
- **`--only`** deploys that Worker and nothing else: its resources, its databases' migrations, its
  images (`--new-images` only names its own, so only the engine has any), its upload, the guard and its
  rollback, the serving check, and the wait for busy objects (web's for `web`, the Tenants' for `repo`,
  none for the rest). The upload is still checked against every live Worker's Durable Object classes.
  It needs `--keep-live`: the Worker's config comes from what's live, never from a plan.
- **Afterwards the Workers are on different commits,** which they must be able to read across, as in any
  changeover. The next deploy of main takes them all onto one again; nothing needs undoing first.
- **Which Worker:** the one whose code the fix changes (`apps/<role>`). A change to `packages/` reaches
  every Worker that imports it; deploy each, one run at a time, or all of them without `--only`.

## What runs

Eight Workers, `<prefix>-web`, `-api`, `-mcp`, `-git`, `-auth`, `-repo`, `-hooks` and `-engine`.
`web` answers at `<host>` and `www.<host>`, `api` at `api.<host>`, and `mcp` at `<host>/mcp`.
`mcp.<host>/mcp` answers too, for clients set up with that address.
[ARCHITECTURE.md](../../ARCHITECTURE.md#the-eight-workers) says what each does and who may call whom.
Beside them:

| What                                                             | Where it's kept                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Accounts, repositories, organizations, inboxes, sessions         | Durable Objects with SQLite, one for each account, repository, and so on      |
| The directory of names, public facts, and sign-in                | Three D1 databases: `<prefix>-directory`, `<prefix>-facts`, `<prefix>-signin` |
| Git packs, archives, release assets, workflow logs and artifacts | The R2 bucket `<prefix>-packs`                                                |
| Session transcripts                                              | The R2 bucket `<prefix>-transcripts`                                          |
| Rendered pages and code reads that never change                  | KV                                                                            |
| Work between Workers                                             | Queues, with one dead-letter queue, `<prefix>-dead`                           |
| The git engine, and what runs workflows                          | Containers                                                                    |

### What's left in R2, and the bucket's rules

githost deletes what it writes once it has been used. It also aborts every multipart upload it
starts that fails or is abandoned. Each one has an owner that ends it:

- **The engine's uploads** (packs, archives, search segments, CI logs ZIPs) belong to the
  repository's EngineDomain from start to finish. Its alarm aborts any upload still open once the
  egress token that started it has expired. If the owner can't be recorded, the upload is aborted
  at once (`apps/engine/src/uploads.ts`).
- **An import's upload** belongs to its row in the repository's RepoDomain. `imports/expire` aborts
  it a day after it starts. A completed import's object is deleted at once, and again by a queued
  delete that retries (`apps/repo/src/imports/imports-ops.ts`).
- **A restore's uploads** belong to its staging, which holds at most 8 open. It aborts them when it
  is dropped, expires, commits or is replaced (`apps/repo/src/export/restore-ops.ts`).
- **A CI artifact's or cache entry's upload** belongs to its row. `ci/abandon-artifact` or
  `ci/abandon-cache` is queued when it's reserved, and aborts the upload once every claim of the job
  that could finish it is dead (`apps/repo/src/ci/`).
- **A push's upload** belongs to its receive in the repository's RepoDomain. A pack over 256 KiB, or
  one whose length git didn't send, goes to R2 before the engine reads it (program
  `notebooks/push-via-r2.md`). The receive's start makes the upload and records it. RepoService aborts it
  when a write fails, and the receive's expiry aborts it when the client went away mid-pack
  (`apps/repo/src/packs/packs-actor.ts`).
- **A fetch stores nothing.** The engine streams its pack, and EngineEgress refuses a fetch pack's
  key.

The packs bucket's lifecycle rules are the backstop. They catch an abort that R2 refused, and the
uploads of a deleted repository. `pnpm selfhost` puts them on the bucket and keeps whatever other
rules it already has:

- **`expire-fetch-tmp`** expires `tmp/` after 1 day. That covers archives the engine builds (a
  cache it rebuilds when one is gone) and an import's object whose delete failed. The name is
  older than streamed fetches.
- **`expire-ci`** expires `ci/` after 90 days. That is the longest retention a repository may set,
  so this only catches what a missed sweep left behind.
- **A rule that aborts incomplete multipart uploads** after 7 days. R2 gives every new bucket one
  of these. `pnpm selfhost` puts it back (`abort-multipart`) if it's gone.

Cloudflare's lifecycle API replaces the whole rule set at once. A bucket set up or changed by hand
needs all three rules, and above all the multipart abort rule.

## Containers

**The git engine** has one Container for each repository in use. It starts at the first call that
needs it and sleeps after two idle minutes (`ENGINE_IDLE_MS`). Streamed clones don't need it. Its
disk is a cache: it refills from R2. Its size follows the repository's:

| Instance     | The repository has at most                                                         |
| ------------ | ---------------------------------------------------------------------------------- |
| `basic`      | 2 million objects and 1.6 GB of packs                                              |
| `standard-1` | 12 million and 3.5 GB                                                              |
| `standard-2` | 18 million and 6.5 GB; also an empty repository, or one whose size isn't known yet |
| `standard-3` | 24 million and 10 GB                                                               |
| `standard-4` | anything larger, though past about 15 GB of packs its disk can run out             |

A push that outgrows its engine is refused with "push again", and the retry starts the larger size.
`ENGINE_CLASS_OBJECTS` and `ENGINE_CLASS_BYTES` change the limits.

**Workflows** get a Container for each run, which stops five idle minutes after its last job.

**How many can be awake at once** is your Cloudflare account's limit, not githost's: by default
60 TiB of memory, 15,000 vCPU and 300 TB of disk
([Containers limits](https://developers.cloudflare.com/containers/platform/limits/)). If every
engine were one size:

| Instance     | Memory, vCPU, disk | Awake at once if all were this type | What binds                             |
| ------------ | ------------------ | ----------------------------------- | -------------------------------------- |
| `basic`      | 1 GiB, 1/4, 4 GB   | 60,000                              | vCPU (memory alone would allow 61,440) |
| `standard-1` | 4 GiB, 1/2, 8 GB   | 15,360                              | memory                                 |
| `standard-2` | 6 GiB, 1, 12 GB    | 10,240                              | memory                                 |
| `standard-3` | 8 GiB, 2, 16 GB    | 7,500                               | vCPU (memory alone would allow 7,680)  |
| `standard-4` | 12 GiB, 4, 20 GB   | 3,750                               | vCPU (memory alone would allow 5,120)  |

The number awake is the number of repositories that needed the engine in any two minutes. Past the
limit, a Container doesn't start and the call that needed it fails. Repositories whose engines are
already awake keep working. Cloudflare raises the limit on request.

## Rotating a signing key

The Workers trust one another through signed seals. auth signs the ones that say who's calling, and each
Worker signs its own calls to the others. Rotating one of those keys takes three runs of `pnpm selfhost`,
each with `--rotate-key` naming the ring: `principal` for auth's seals, or a Worker's name (`repo`, `api`,
and so on) for its calls.

1. **Publish.** A new key goes to every Worker, and the old one still signs.
2. **Switch,** at least 15 minutes later. The new key signs, and the old one stays in the ring without
   signing. The
   wait is there because a Durable Object keeps running the code it had until it next goes idle, minutes
   after a deploy says it's done, and before that it can't open what the new key signs.
3. **Retire,** once every seal the old key signed has expired: 16 minutes after the switch for most rings
   (their seals live a minute), and a day and 15 minutes for `repo`'s, whose job tokens live a day. The old key goes.

The engine's key waits longer to retire: 6 hours and 15 minutes, for the tokens its containers use to
reach storage. Its containers keep using the key they started on, and each starts again on the new key at
its first moment with no call in flight. One that's never had such a moment by retire is restarted
then, after its calls in flight finish or a minute passes.

A step's wait counts from the end of its run, once every Worker is on the deploy that carries it. If a run
fails before then, run it again without `--rotate-key` to finish it; the next step waits until you have.

Each run says what it did and when the next step may be taken, and it refuses a step that comes too soon.
Where the rotation stands is kept with the instance's keys, so the next run picks up from there.

## Limits on requests

- **Size.** Your zone's plan caps a request's body: 100 MB on Free and Pro, 200 MB on Business. A
  larger push is refused with a 413. A large repository comes in through an import, in parts
  ([Large pushes](../using/repositories.md#large-pushes)).
- **Subrequests.** Every route has a small fixed number, and its Worker's limit is set just above the
  highest, so none grows with the size of anything.

### Rate limits: anonymous callers

githost counts signed-in people's and agents' requests itself ([Rate limits](../api/rate-limits.md)).
Cloudflare's rate-limiting binding counts anonymous ones, by address, approximately, and separately
in each Cloudflare location. It allows periods of 10 or 60 seconds only
([Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)),
so the limit is 60 a minute rather than GitHub's 60 an hour. For GitHub's figure, add a WAF
rate-limiting rule for `/api/v3/*` and `/api/graphql` requests without an `Authorization` header.

## Push hooks run in the Worker Loader

A repository's [push hooks](../using/mods.md) run in a Dynamic Worker, with no network, no keys and
50 ms of CPU for each call. Dynamic Workers need the Workers Paid plan and bill only when used
([pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)): requests and CPU at Workers
rates, and $0.002 for each distinct Dynamic Worker a day, past 1,000 a month. One is a repository's
`register.ts` at one version, however often it runs. Hook runs don't count toward plans.

## Cost

There's no measured cost for a whole instance yet. These are Cloudflare's prices (Workers Paid,
December 2026):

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

**Container memory is what drives the cost.** A Container is billed for its memory while it's awake,
busy or not: a `standard-2` costs about $0.055 an hour for memory, plus CPU while it works. Ten
`standard-2` engines kept awake all month would cost about $400. The idle time and the size are what
you can change.

## Plans and limits (off by default)

An instance has no plans, no limits and no metering until you set `PLANS`. Set it to sell githost to
others, or to share out your own instance fairly with no billing. Every account, a person's or an
organization's, has one plan: the `default` until it's changed.

`PLANS` is a setting of the `auth` Worker, as JSON. With `pnpm selfhost`, it's a string in
`githost.config.jsonc`'s `vars`, and the next run applies it:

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

- **`ciMinutes`** is workflow minutes in a calendar month (UTC), each job rounded up to a minute.
  **`storage`** is bytes kept: packs, release assets, and workflows' artifacts and caches.
  **`repositories`** and **`agents`** are counts. A limit you leave out is no limit.
- **The numbers are where warnings start.** An account is told at 80% and at 100%. githost refuses
  what would cost more only past the number times `grace`. Repositories and agents have no grace.
  A job that's already running finishes, and nothing stored is deleted.
  [Plan and usage](../api/billing.md#plan-and-usage-plans-a-githost-extension) has what's counted and
  what a refusal says.
- **Pushes are never charged or refused for time,** only for storage.
- **`price`** is what people read. **`stripePrice`** is the Stripe price that buys the plan.
- **`"listed": false`** makes a plan nobody sees or is offered, for your own accounts. Only a site
  administrator can give it. The default plan has to be listed.
- **Your own organization is limited too.** It starts on the default plan like every other account.
  Before you move repositories in, put it on an unlisted plan with no limits, or pushes are refused
  once it's past the default plan's storage.
- **A mistake in `PLANS` fails requests** rather than quietly running with no limits.

A site administrator sets an account's plan with
`PUT /api/v3/admin/accounts/<login>/plan {"plan": "paid"}`.

**How much runs at once** is separate from plans: 20 workflow jobs and 20 agents' sessions for each
account. A site administrator changes either with
`PUT /api/v3/admin/accounts/<login>/places {"jobs": 100, "sessions": 100}`
([Billing in the API](../api/billing.md)).

## Billing with Stripe (optional)

Three things together turn billing on, all in the `auth` Worker, with your own Stripe account:

1. `PLANS` with a `stripePrice` on at least one plan.
2. The secret `STRIPE_SECRET_KEY`: your account's secret key, or better a restricted key that can
   write Customers, Checkout Sessions, Customer portal and Subscriptions.
3. The secret `STRIPE_WEBHOOK_SECRET`: the signing secret (`whsec_…`) of the webhook endpoint below.

Without all three, the pages show no billing and Stripe's webhook answers 404. Plans and their limits
work without Stripe.

`pnpm selfhost` sets the two secrets from the same file as the sign-in providers',
`githost-auth.<env>.env` in the secrets folder, since `auth` is the Worker that reads both:

```sh
cat >> ~/.config/githost/secrets/githost-auth.prod.env <<'END'
STRIPE_SECRET_KEY=rk_live_…
STRIPE_WEBHOOK_SECRET=whsec_…
END
```

Then rerun the deploy. It says `billing: Stripe's secrets` in its Secrets step, or `billing: off`
when the file has neither, and never prints a value. One without the other stops the run before
anything is created. Removing them from the file later doesn't remove them from `auth`: a deploy only
sets secrets. Delete them in Cloudflare's dashboard (or with `cf`) to turn billing off again. This
hasn't been walked against a live Stripe account on an instance `pnpm selfhost` deployed.

### What it does

- **Upgrading:** an account owner (a user for themselves, or an org's owner for the org) chooses a paid plan on the Billing page (Settings → Billing, or the org's settings). githost creates a Stripe customer for the account, records it in the account's Durable Object, and redirects to a Stripe Checkout Session in subscription mode for the plan's price. The session's `client_reference_id`, its metadata and the subscription's metadata name the account (`githost_account`, `githost_account_id`). Success and cancel both return to that page.
- **Managing:** "Manage billing" opens a Stripe customer portal session for the account's recorded customer. There the owner changes plan, updates the card, sees invoices, or cancels.
- **Webhooks:** `POST /billing/webhook` verifies `Stripe-Signature` (HMAC-SHA256, five minutes' tolerance) before reading anything else. It finds the account from githost's metadata, which is only a pointer. It checks the event's customer against the one the account recorded, and records the event id. Then it answers 200 straight away, with one Durable Object call. The account's own queue then applies the event, one at a time: it re-reads the subscription from Stripe, checks that the customer is again the account's, and sets the plan the subscription's current state entitles. So repeated, late and out-of-order deliveries all end at Stripe's current state.
- **Downgrades:** `active`, `trialing` and `past_due` keep the paid plan (`past_due` means Stripe is still retrying the card). `unpaid`, `canceled`, `incomplete_expired` and `paused` fall back to the default plan. Nothing is deleted. Over a limit, the exceeded resource becomes read-only until usage is back under it or the plan rises.

githost calls Stripe's API at version `2026-11-18.endive`. The webhook endpoint should use the same
version.

### Turning it on

In Stripe's Dashboard, first in test mode, then the same again in live mode:

1. **Products and prices:** one product per paid plan, each with a recurring price. Put each price id (`price_…`) in that plan's `stripePrice`.
2. **Customer portal** (Settings → Billing → Customer portal): save a configuration that lets customers cancel (at period end is the kind choice), update payment methods and see invoices. To let them switch plans, add your plans' products and prices under "Subscriptions → customers can switch plans". To use a configuration other than the default, set its id (`bpc_…`) as the `STRIPE_PORTAL_CONFIGURATION` var.
3. **Webhook endpoint** (Developers → Webhooks → Add destination): snapshot events, API version `2026-11-18.endive`, URL `https://<your origin>/billing/webhook`, and these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`.
   Or, with the API: `curl https://api.stripe.com/v1/webhook_endpoints -u "$STRIPE_SECRET_KEY:" -d url=https://<your origin>/billing/webhook -d api_version=2026-11-18.endive -d "enabled_events[]=checkout.session.completed" -d "enabled_events[]=customer.subscription.created" …` (one `enabled_events[]` per event). The response's `secret` is the signing secret.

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
