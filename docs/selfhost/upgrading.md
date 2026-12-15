---
title: Upgrading
description: "Moving an instance to a new release, the way back through a backup, and how githost's storage changes from one release to the next."
order: 3
---

# Upgrading

This page is for whoever runs an instance: how to move it to a new release, and the way back if one goes wrong. Its second half, [How storage changes](#how-storage-changes), is for whoever changes githost's storage.

## Upgrades

githost is released as git tags, made only on commits that passed its acceptance battery. Versions are below 1.0 for now: a release that needs something from you bumps the minor version (`v0.3.0` → `v0.4.0`), and anything else bumps the patch version. [CHANGELOG.md](../../CHANGELOG.md) says, release by release, what needs your action: secrets, settings, resources. **Read it before upgrading.**

**Back up first.** githost keeps no compatibility between releases: a release reads the state its own code writes, and nothing promises that an older release can read it after an upgrade. So the way back from an upgrade is a backup taken just before it, on the release you're leaving ([Back up every repository](backup.md#back-up-every-repository)), not a rollback.

An upgrade is:

```sh
node scripts/backup.ts all --out <dir>   # on the release you're leaving; see Backups
git fetch --tags
git checkout <tag>        # the release you're moving to; git tag --sort=-v:refname | head -1 names the newest
GITHOST_SKIP_PREBUILD=1 pnpm install --frozen-lockfile
pnpm selfhost
```

`pnpm selfhost` creates whatever the new release needs, copies its images, deploys, and applies the D1 migrations. Each Durable Object brings its own tables up to date the next time it starts (below). Your settings, secrets and data stay as they are. If CHANGELOG.md flags an **Action** for any release you're passing, do it as it says.

**Required stops** (`scripts/selfhost/stops.ts`): an instance from before v0.2.0 must run v0.1.0 and then v0.2.0 before it goes past them. `pnpm selfhost` records the version it deployed in the instance's own R2 bucket (`selfhost/deployed.json`), reads it before it deploys anything, and refuses to skip a stop, telling you which release to run first. A new instance has nothing to skip.

**Logins a release reserves.** A release can reserve a new top-level path for githost's own pages, and with it a login no account may take. If an account on your instance already has it, githost treats that login as no account's after the upgrade: the account and its repositories answer 404 in the browser, the API and git, and it can't sign in. Its data stays stored. Before it deploys anything, `pnpm selfhost` looks for such accounts and refuses, naming each one. Tell their owners and move what they need to an account with another login (clone the repositories and push them there), then rerun with `--accept-reserved`. CHANGELOG.md flags each newly reserved login as an **Action**.

**Resources a release stops using** aren't deleted for you. After each run, `pnpm selfhost` lists any D1 database or queue the instance used before and this release doesn't. Back up what you want to keep, then run `pnpm selfhost --prune`. It deletes exactly the listed ones after you confirm, or with `--yes`, and only ever considers what this instance used.

**Upgrades are all at once.** Gradual deployments (a percentage of traffic on the new version) don't work with how githost declares its Durable Objects.

### If an upgrade goes wrong

1. **Report the problem**, with the release you upgraded from and to.
2. **Go back through the backup.** Check out the release you upgraded from, deploy it as a new instance with `pnpm selfhost`, and restore the backup you took before the upgrade onto it ([Restore a whole instance](backup.md#restore-a-whole-instance)). An export restores only on the release that wrote it: restoring it onto a newer or an older release is refused, naming the migrations that differ.
3. **If data itself was damaged** and no backup covers it, restore from a point in time ([On a bad day](backup.md#on-a-bad-day)).

Don't `wrangler rollback` the Workers. The older code would serve state the newer one has migrated, which nothing promises it can read.

## How storage changes

An instance holds people's repositories, issues and history. An upgrade that loses or corrupts them is the worst thing githost can do, so every store changes the same way: through a versioned, append-only list of schema migrations that the store's one writer applies to whatever state it already has.

### The stores

| Store                  | What changes it                                                                                                                                      | Where the version is recorded    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Durable Object SQLite  | each aspect's migrations, `apps/<worker>/migrations/<aspect>/NNNN-<name>.sql`, applied by the object itself on start (`packages/lib/src/migrate.ts`) | `_migrations` in each object     |
| D1 databases           | numbered `.sql` files per database, applied by `pnpm selfhost` before it deploys (`scripts/d1-migrations.ts`)                                        | `d1_migrations` in each database |
| Durable Object classes | each Worker's declared classes (`config/workers.ts`, its `resources.ts`)                                                                             | Cloudflare                       |

### Durable Object SQLite

Each Domain keeps its tables by _aspect_: a repository's Domain holds `refs`, `packs`, `issues`, `pulls`, `ci` and the rest, each aspect owning its tables. Every aspect has its own numbered, append-only list of migrations, one `.sql` file per entry under `apps/<worker>/migrations/<aspect>/`, imported as text and listed in the aspect's `<aspect>-sql.ts` as `{ aspect, version, name, sql }`. The Domain's list is every aspect's entries, in the order they apply.

On every start, the object calls `applyAspectMigrations(ctx.storage, LIST)`. It reads `_migrations` (one SELECT), runs each entry it hasn't recorded, in order, and records it. Each entry runs in its own transaction together with its record, so it happens whole or not at all, and once per object. An object that sits idle through three releases applies all three releases' entries, in order, the next time it wakes.

#### Adding a column (or a table, or an index)

1. Write the aspect's next file, for example `apps/repo/migrations/issues/0004-issue-pinned.sql`:
   ```sql
   -- Pinned issues (GitHub's pinned_issue): null until pinned.
   ALTER TABLE issues ADD COLUMN pinned_at INTEGER;
   ```
2. Import it in the aspect's `-sql.ts` and append its entry to the aspect's list.
3. That's all. `applyAspectMigrations` checks that each aspect's versions climb 1, 2, 3, with no gaps or repeats.

#### The rules, and why

- **Append only.** Never edit, renumber or remove an entry that has landed on main. Objects that applied it won't run it again, so an edit reaches only new objects, and the two drift apart without anyone noticing. A fix is a new entry.
- **Schema, not data.** An entry changes tables: it adds, alters or drops them, and a column it adds has a default. githost runs no data migration over what an older release wrote. A change that would need one (a value computed from other rows, data moved between objects) is designed so it doesn't, or waits until it can.
- **One release at a time.** A release reads what its own entries made; nothing promises that the release before it can read the result. So a rename or a drop can land in the same release as the code that stops reading the old shape, and the way back is a backup, not a rollback ([If an upgrade goes wrong](#if-an-upgrade-goes-wrong)).
- **Bounded.** An entry runs inside one object's start, so it may only do work bounded by that object's own rows: an ALTER, an index. Anything that reaches other objects, D1 or R2 runs in the object's alarm or through a queue, in pages, like any other growing work.
- **No guarded ALTERs in constructors.** No try/catch ALTERs or `pragma_table_info` checks: an entry runs exactly when it's needed, so it doesn't guard itself. No inline `CREATE TABLE` either: a table is made by its aspect's migration.
- **Exports follow the schema.** An export ([Backups](backup.md)) records every migration its objects had applied, and a restore takes it only where the target has exactly those for each aspect it restores. A new table that holds momentary or instance-bound state belongs in the export's not-exported list, with the reason. Retention follows the rows: a window on an exported object (a CI log, an artifact) counts from a time in a row, never from the R2 object's upload time or an R2 lifecycle rule. Restore re-uploads objects, which would restart such a window.

### D1

Each D1 database has one writer, and its migrations are numbered `.sql` files, recorded by file name in the database's own `d1_migrations`. `pnpm selfhost` applies them before it deploys the code that needs them; serve and the tests apply the same files themselves. The rules above apply unchanged.

### Durable Object classes

Cloudflare records each Worker's Durable Object classes. Deleting a class removes its namespace and every object's data permanently, with no trash, so a class is deleted only once nothing reads it and its data has moved or a backup holds it. Renaming a class keeps its data. Cloudflare doesn't roll a Worker back across a class's lifecycle change, one more reason the way back is a backup.

Source: Cloudflare, _Durable Object class exports_ (developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), read 2026-12-11 and 2026-12-12.

### How upgrades are proven

Not across releases: githost keeps no compatibility with state an older release wrote. The gate proves that one release's data comes out whole and goes back whole. The `backup` suite (`tests/backup/run.ts`) serves the system, seeds it through its own API and git (users, agents, tokens, an org and team, repositories with branches and tags, issues, pull requests with reviews, branch protection, releases, statuses, check runs, a workflow run and a webhook), exports a repository and the whole instance with `scripts/backup.ts`, restores them on the same instance and onto a second, empty one, and compares everything it reads back.

**Next:** [Backups](backup.md): getting data out whole, and putting it back.
