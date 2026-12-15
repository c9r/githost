---
title: Upgrading
description: "Moving an instance to a new release, required stops, the way back if one goes wrong, and how every store changes through versioned migrations."
order: 3
---

# Upgrading

This page is for whoever runs an instance: how to move it to a new release, what a required stop is, and the way back if an upgrade goes wrong. Its second half, [How storage changes](#how-storage-changes), is for whoever changes githost's storage.

## Upgrades

githost is released as git tags, made only on commits that passed its acceptance battery. Versions are below 1.0 for now: a release that needs something from you bumps the minor version (`v0.3.0` → `v0.4.0`), and anything else bumps the patch version. [CHANGELOG.md](../../CHANGELOG.md) says, release by release, what needs your action: migrations, secrets, settings. **Read it before upgrading.**

An upgrade is:

```sh
git fetch --tags
git checkout <tag>        # the release you're moving to; git tag --sort=-v:refname | head -1 names the newest
GITHOST_SKIP_PREBUILD=1 pnpm install --frozen-lockfile
pnpm selfhost
```

That's the whole upgrade. `pnpm selfhost` creates whatever the new release needs, copies its images, deploys, and migrates every database before it finishes. Your settings, secrets and data stay as they are. If CHANGELOG.md flags an **Action** for any release you're passing, do it as it says.

**Required stops.** Some releases must run before you go past them, because a later release can no longer read what they migrate. The first is **v0.1.0**: v0.2.0 deletes a Durable Object class whose data v0.1.0 moves. The second is **v0.2.0**: v0.3.0 drops the directory's copies that v0.2.0 stops reading. To go from before a stop to past it, run `pnpm selfhost` at the stop first, then check out the release you want and run it again. CHANGELOG.md marks each stop, and `scripts/selfhost/stops.ts` lists them.

You don't need to keep track yourself. After each deploy, `pnpm selfhost` records the version it deployed in the instance's own R2 bucket (`selfhost/deployed.json`): the release tag if your checkout is exactly on one, or else the commit. Before it deploys anything, it reads that record and refuses to skip a stop, telling you which release to run first. A new instance has nothing to skip. An instance last deployed before versions were recorded has no record. If it already runs the stop or later, say so once with `--deployed v0.1.0`. Otherwise, run the stop first.

**Logins a release reserves.** A release can reserve a new top-level path for githost's own pages, and with it a login no account may take. If an account on your instance already has it, githost treats that login as no account's after the upgrade: the account and its repositories answer 404 in the browser, the API and git, and it can't sign in. Its data stays stored. Before it deploys anything, `pnpm selfhost` looks for such accounts (one query on the accounts database) and refuses, naming each one. githost has no rename yet, so tell their owners and move what they need to an account with another login (clone the repositories and push them there), then rerun with `--accept-reserved`. CHANGELOG.md flags each newly reserved login as an **Action**.

**Resources a release stops using** (the first: the `githost-index` D1 database after v0.2.0) aren't deleted for you. After each run, `pnpm selfhost` lists any D1 database or queue the instance used before and this release doesn't: "No longer used by this release: githost-index (D1)". Back up what you want to keep (`pnpm exec wrangler d1 export githost-index --remote --output githost-index.sql` in `apps/gateway`; with a prefix, the name is `<prefix>-index`, as listed), then run `pnpm selfhost --prune`. It deletes exactly the listed ones after you confirm, or with `--yes`. It only ever considers what this instance used, never other names with the same prefix.

<a id="event-shards"></a>**Event shards: two runs.** githost no longer shards its queues. If your config sets `eventShards` above 1, your instance has copies of its queues (`githost-events-1`, `githost-index-1`, … up to `eventShards` − 1), and messages may still wait in them. **Required:** don't remove `eventShards` on the first run past this release. With it still set, `pnpm selfhost` sends everything to the main queues and keeps a consumer on each copy, so the copies drain, and it says so, naming them. When each copy shows no backlog (the dashboard, or `pnpm exec wrangler queues info <name>` in `apps/gateway`), remove `eventShards` from your config and run `pnpm selfhost` again. That drops their consumers, and the copies are listed as no longer used, for `--prune`. Removing `eventShards` before they're empty leaves whatever they hold undelivered: notifications, webhooks and index updates (the index repairs itself; the others are lost).

**Schema changes expand, then contract.** A release only adds to what the previous release reads: a new column or table, which only the next release depends on. Removing something waits a release, until no release that might be running still reads it. So the previous release always works on the upgraded data, and that's what makes the way back below safe. (How githost's code keeps to this: [How storage changes](#how-storage-changes), below.)

### If an upgrade goes wrong

1. **Roll the Workers back** to the versions before the upgrade:
   ```sh
   cd apps/gateway
   pnpm exec wrangler rollback --name githost-gateway
   pnpm exec wrangler rollback --name githost-web
   ```
   (Use your prefix if it isn't `githost`.) Data written by the new version stays, and the previous version can read it, because a release only adds to what the one before it reads. The older code leaves the migrations it doesn't know about alone, and serves.
2. **Check out the previous tag** so your clone matches what's running, and report the problem.
3. **Last resort, if data itself was damaged:** restore from a point in time ([Backups](backup.md)).

Limits of rolling back:

- **One release only:** back to the release you upgraded from. A release may remove what the release before it stopped reading, so code two releases back may not work with the data. To go further back, restore from backup or a point in time.
- **Not across a Durable Object class change.** Cloudflare refuses to roll back past a release that deletes, renames or transfers a Durable Object class. Such a release says so in CHANGELOG.md, and for it, point-in-time recovery is the way back. `pnpm selfhost` enforces this too: from its version record, it refuses to deploy a checkout from before such a release (the first is v0.2.0) over an instance that runs it or later, and says to restore instead. Required stops are listed in `scripts/selfhost/stops.ts`. The refusal comes from the setup in the checkout you roll back _to_, which knows only the contracts up to itself. So each run also records the latest contract the instance is past (its _floor_), and later setups refuse to go below the recorded floor even when they don't list that contract. Older setups don't read the floor: v0.1.1 and later refuse to go back across v0.2.0, but **never run `pnpm selfhost` from a checkout older than the instance's latest contract** (a v0.1.0 checkout past v0.2.0, say, or a v0.2.x checkout past a later contract). Restore from a point in time instead. The first setup that reads the floor is v0.3.0's.
- **Upgrades are all at once.** Gradual deployments (a percentage of traffic on the new version) don't work with how githost declares its Durable Objects.

## How storage changes

An instance holds people's repositories, issues and history. An upgrade that loses or corrupts them is the worst thing githost can do, so every store changes the same way: through a versioned, append-only list of migrations that runs against whatever state the instance already has. This part is for whoever changes githost's storage.

### The stores

| Store                                                                  | What changes it                                                                                                                             | Where the version is recorded       |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Durable Object SQLite (Repo, Account, Registry, Tenant, Inbox, Search) | each class's migration list, applied by the object itself on start (`src/migrate.ts`)                                                       | `_migrations` in each object        |
| R2 layout (where a repository's bytes live)                            | `R2_LAYOUT` in `src/layout.ts`, moved by the Repo DO's alarm in pages                                                                       | `meta.r2_layout` in each Repo DO    |
| D1 databases                                                           | numbered `.sql` files per database under `apps/gateway/migrations/<database>/`, applied by the one Durable Object that writes that database | `_migrations` in that writer object |
| Durable Object classes themselves                                      | `exports` in `apps/gateway/wrangler.production.jsonc` (see below)                                                                           | Cloudflare                          |

### Durable Object SQLite

Each class keeps its tables by _aspect_: the Repo DO holds `core` (refs, ref log, packs), `collab`, `ci`, `provenance`, `access`, `decisions`, `releases`, `forks`, `events`, `hooks`, `rate`, `protection` and `queue` (the merge queue's entries). Every aspect has its own numbered, append-only list of migrations. Each migration is an object `{aspect, version, name, sql}`, where `sql` is a `.sql` file imported as text, or `{aspect, version, name, run}` for a backfill that needs code. The class's list (`REPO_MIGRATIONS` in `src/repo/schema.ts`; `ACCOUNT_MIGRATIONS`, `REGISTRY_MIGRATIONS`, `TENANT_MIGRATIONS`, `INBOX_MIGRATIONS` and `SEARCH_MIGRATIONS` beside their classes) is every aspect's entries, in the order they apply.

On every start, the object calls `applyAspectMigrations(ctx.storage, LIST)`. It reads `_migrations` (one SELECT), runs each entry it hasn't recorded, in order, and records it. Each entry runs in its own transaction together with its record, so it happens whole or not at all, and once per object. An object that sits idle through three releases applies all three releases' entries, in order, the next time it wakes.

Version 1 of every aspect that existed before versions began (githost d3498681) is the code that built its tables then: `CREATE TABLE IF NOT EXISTS` and try/catch `ALTER TABLE`. It's idempotent, so state written by any earlier githost upgrades through it. That code is frozen; each function it calls says so.

#### Adding a column (or a table, or an index)

1. Write the next file for the aspect, for example `apps/gateway/migrations/collab/0002-issue-pinned.sql`:
   ```sql
   -- Pinned issues (GitHub's pinned_issue): null until pinned.
   ALTER TABLE issues ADD COLUMN pinned_at INTEGER;
   ```
2. Import it and append an entry at the end of the class's list:
   ```ts
   import collab0002 from "../../migrations/collab/0002-issue-pinned.sql";
   // …
   { aspect: "collab", version: 2, name: "issue-pinned", sql: collab0002 },
   ```
3. That's all. `applyAspectMigrations` checks that each aspect's versions climb 1, 2, 3, with no gaps or repeats. `apps/gateway/test/migrate.test.ts` builds each class's state from before versions (the baselines alone, nothing recorded) and runs the whole list over it, so only the baselines need to be idempotent and your entry is applied once, and the upgrade test (below) serves state from an older githost through your entry.

A new aspect in an existing class starts at version 1 with a plain `CREATE TABLE`, not `IF NOT EXISTS`: no object has it yet.

#### The rules, and why

- **Append only.** Never edit, renumber or remove an entry that has landed on main. Objects that applied it won't run it again, so an edit reaches only new objects, and the two drift apart without anyone noticing. A fix is a new entry.
- **Expand, then contract.** A release's migrations must leave data the previous release can still serve. `wrangler rollback` brings back the old Worker code but not the old schema, and rolling back is an operator's first move on a bad day. So in one release: add tables, add nullable columns or columns with defaults, and backfill. Renames, drops and new NOT NULL constraints without a default wait for a later release, once no shipped code reads the old shape. The code is also built to tolerate a rollback: an object whose `_migrations` records entries the running code doesn't know (it was migrated by a newer release) leaves them alone and serves.
- **Bounded.** An entry runs inside one object's start, so it may only do work bounded by that object's own rows: an ALTER, an index, or a backfill of its own tables. Anything that reaches other objects, D1 or R2 runs in the object's alarm or through a queue, in pages, like any other growing work (`PLAN.md`, _Bounded subrequests_).
- **No more try/catch ALTERs or `pragma_table_info` checks in constructors.** An entry runs exactly when it's needed, so it doesn't need to guard itself.
- **Read every `RETURNING` cursor in a `run` entry.** An unread cursor inside `transactionSync` fails the object with an opaque "internal error".
- **Exports follow the schema.** A per-repository export ([Backups](backup.md)) takes every Repo DO table not listed in `NOT_EXPORTED` (`src/repo/export.ts`), and a restore brings old exports up through your entries. A new table that holds momentary or instance-bound state belongs in that list, with the reason. Retention follows the rows: a window on an exported object (a CI log, an artifact) counts from a time in a row, never from the R2 object's upload time or an R2 lifecycle rule. Restore re-uploads objects, which would restart such a window.

### D1

The directory is one D1 database (`githost-accounts`), its own source of truth: requests and consumers write it directly, one batch each. Its migrations are numbered `.sql` files in `apps/gateway/migrations/d1-accounts/` (`src/d1-schema.ts`), recorded by file name in D1's own `d1_migrations`. `pnpm selfhost` applies them right after it deploys, through the post-deploy sync (`POST /-/setup/migrate`); until then the new code's directory writes answer 503 with Retry-After and change nothing, while reads keep serving. Serve and the tests apply the same files themselves. The rules above apply unchanged, and these too:

- **Writes wait for the schema.** Every directory write checks, in its own batch, that `d1_migrations` has as many files as the code bundles, and refuses (a 503 to the client) until it has. So a deploy whose migration step failed serves reads and refuses writes; rerun `pnpm selfhost`. Never delete a row of `d1_migrations`: the check counts them.
- **Readers stay one release behind.** A migration lands before the code, so a release's reads can't depend on a column the same release adds only if the old code's reads still work against it: expand, then contract in a later release.
- **The crossing from the Registry is a move, not an upgrade.** An instance whose directory is still in the Registry Durable Object (releases before the D1 directory) has no in-place path: `pnpm selfhost` refuses it and says how to move it (back up with the release it runs, deploy this one as a new instance, restore; [Backups](backup.md#restore-a-whole-instance)).

### R2

`src/layout.ts` describes the layout: packs, release assets, CI logs and artifacts, and search segments, each under the repository's storage key. Each Repo DO records the layout its objects are in (`meta.r2_layout`, which the `core` migrations set), and an export names it.

To change the layout, bump `R2_LAYOUT` and add a migration that marks repositories as pending. Then the Repo DO's alarm moves objects a bounded page at a time (a fixed number of R2 calls per alarm run), and records the new version when it's done. Until then, readers look in both places. Never move objects in one request, or in a migration: a bucket's size has no bound, and a request's subrequests must not grow with it.

### Durable Object classes

`wrangler.production.jsonc` declares the classes with `exports` (Cloudflare's declarative form), not the older `migrations` array. The two can't be combined in one configuration, and once a Worker deploys with `exports` it can't go back. After a first real deploy, `exports` _is_ the class history:

- **Never just remove an entry.** To delete a class, mark it `"state": "deleted"` and remove the class from the code in the same deploy. Deleting removes the namespace and every object's data permanently, with no trash. Move the data somewhere first.
- **To rename a class**, keep the old name with `"state": "renamed", "renamed_to": "New"` and add the new name. Its data moves.
- The local `wrangler.jsonc` keeps its own `migrations` array for Miniflare. When a class is added, renamed or deleted, change both files.

- **A deletion is one-way.** Cloudflare doesn't roll a Worker back across a class's lifecycle change, and it doesn't say what declaring a deleted name again does. A release that deletes a class can't be rolled back with Cloudflare's rollback. Neither can `pnpm selfhost` on the release before it. That's why a deletion comes only after a required stop (below), once nothing reads the class.

Source: Cloudflare, _Durable Object class exports_ (developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), read 2026-12-11 and 2026-12-12.

### Required stops

Expand, then contract. When data moves to a new home, one release (the expand) writes and reads only the new home, and moves what the old one held. A later release (the contract) deletes the old home. An instance must run the expand before it goes past it, or the contract would delete data nothing has moved yet. That expand is a **required stop**. `scripts/selfhost/stops.ts` lists them, CHANGELOG.md marks them, and `pnpm selfhost` refuses to skip one ([Upgrades](#upgrades)).

| Stop       | What it moves                                                                                                                                                                                                                                                                                                                                   | The contract after it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v0.1.0** | The cross-repository index (feed, repository lists, pull request index, org members, teams, grants) from the singleton Index DO and `DB_INDEX` into each org's and user's Tenant DO. The post-deploy sync (`POST /-/setup/migrate`, or `POST /api/admin/mirror/sync`) fills the tenants a page at a time and reports `pending` until it's done. | **v0.2.0** deletes the `Index` class (`"state": "deleted"`; local tag `v9`) and its data, and unbinds `DB_INDEX`. Once v0.2.0 is serving, that database is unused: `pnpm selfhost --prune` deletes it (or `wrangler d1 delete <prefix>-index` by hand, `githost-index` without a prefix). After the upgrade, repository search matches existing repositories by name at once, and by description once each tenant's facts fill has run, typically within minutes; the post-deploy sync doesn't wait for it. |
| **v0.2.0** | Direct grants for listings (`GET /api/agents` asks tenants since v0.2.0) and repository search (each caller's home Tenant searches every repository they hold a role on, private ones included; descriptions filled from the accounts database).                                                                                                | **v0.3.0** drops the Registry's `grants` and `grant_seq` and the accounts database's `grants`, and keeps search facts there for public repositories only: each Tenant has the directory forget its private repositories' facts, after its own fill (so v0.2.0's fill must have run, which the stop guarantees). It also deletes the `Search` class (`"state": "deleted"`; local tag `v10`), unused since v0.2.0 moved each code index manifest into its Repo DO. No resource to prune.                      |

To add a stop: the expand reads and writes nothing from the old home, its sync moves the old home's data and reports `pending` until it's done, and its tag goes in `REQUIRED_STOPS` in the release that contracts. The upgrade suite (`tests/upgrade`, below) pins the stop as its baseline when the contract lands. The stop seeds the state and serves it again after the contract, so the contract can't lose anything the stop still serves.

### How upgrades are proven

The gate's `upgrade` suite (`tests/upgrade/run.ts`) checks the whole path, not only the schema:

1. An older githost, the commit pinned in `tests/upgrade/baseline.json`, is built and served with a fresh state. It's seeded through its own API and git: users, agents (one with a rotated token, one revoked), a fine-grained token, an org and team, repositories with branches and tags, issues with labels, a milestone, assignees, comments and reactions, a merged and an open pull request with reviews and line comments, branch protection, releases with an asset, statuses, a check run with an annotation, a real workflow run, and a webhook. Everything it serves is recorded (`snapshot.ts`).
2. This code serves a copy of that state. Everything recorded must still be there and unchanged (newer code may add fields).
3. The baseline serves the state this code migrated, and everything must match again. This proves a rollback works. (Past a class deletion, it proves the data stays readable to the older code, but Cloudflare won't roll back across the deletion: see "Durable Object classes".) A contract release whose pin can't go back at all (it drops tables the baseline writes) may skip this step: `back.skip` in `tests/upgrade/baseline.json` gives the reason, and `back.for` names the pinned commit, so a later re-pin that forgets to remove it fails.
4. This code serves the state once more and takes writes: a push, a comment, a new pull request numbered after the seeded ones, and a new agent and repository. Then `schema.ts` compares, class by class, the SQLite of objects made fresh with the ones upgraded. A difference means a shipped migration was edited.

The first run in a checkout builds and seeds the baseline, which takes minutes. The result is cached under `target/upgrade/`, or under `GITHOST_UPGRADE_CACHE`. After that, the suite takes about 20 seconds. **When a release is tagged, re-pin:** put the tag's commit in `baseline.json`. The seed may only use what the baseline serves.

**Next:** [Backups](backup.md): getting data out whole, and putting it back.
