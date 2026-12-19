---
title: Upgrading
description: "Upgrading an instance isn't supported yet. How githost's storage changes from one release to the next."
order: 3
---

# Upgrading

**There's no way to upgrade an instance in place yet.** Rerunning [`pnpm selfhost`](deploy.md)
from a newer checkout deploys it, and the way back from a deploy that goes wrong is a backup. So
take one first, with an administrator's token, and name it to the deploy:

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup backup ./backups
pnpm selfhost --host git.example.com … --backup ./backups
```

The deploy checks every file of the backup you name. If that one won't do, or you name none and it
finds none from the last 24 hours, it warns at the start and again at the end, and goes on
([Before a deploy](deploy.md#before-a-deploy-a-recent-backup)). If the new version
turns out wrong, deploy the version the backup records and
[restore the backup onto it](backup.md#restore-a-whole-instance).

Beyond that, the only check against what the instance ran before is this: before uploading anything,
the plan and the deploy confirm that Cloudflare will accept each Worker's upload in turn (see
[Durable Object classes](#durable-object-classes)). Nothing checks the data itself.

## Events a home refused

An account's home (its Tenant) takes what happens elsewhere as streams of events: its account's changes from auth, each repository's from the repository. An event the home can't apply (one a newer version wrote that this one doesn't know, or one that throws, such as a row a CHECK refuses) is refused, acked past and kept whole for 90 days, so the events behind it still arrive. The log says `tenant t<id>: refused <stream> seq <n> (<type>: <why>)`.

What narrows someone's authority is never left undone. An agent's grant, revocation, retirement or deletion that throws denies the agent at its home: every repository refuses it (`no-grant`) until a grant applies again. A lowered repository cap, an agent's chain, or a repository made private, deleted or removed, that throws stalls its stream instead, as before: the sender retries it until it applies, and `stream: delivery failed` says why.

Once a deploy has fixed what refused one, apply it again, as a site administrator:

- `GET /api/v3/admin/accounts/<login>/refused` lists what the person's or organization's home refused, oldest first, each event whole with why it was refused, or why it stays after a replay (`?after=<next>` for the next page).
- `POST /api/v3/admin/accounts/<login>/refused/replay {"stream": {"kind": "account", "id": 42}, "seq": 7}` applies one again. `{"applied": true}` forgets it; `{"applied": false, "why": …}` keeps it, with that reason. A 409 `superseded` means a newer one has applied since, so it's forgotten too.

A home also replays on its own, the first time it wakes on a new version: twenty kept events at a time, oldest first, each logged as `tenant t<id>: replayed <stream> <type> seq <n>: applied | kept (<why>) | superseded by seq|version <n>`. On its own it applies only what can't give anyone more access: a repository's facts, checks, labels, tags, feed and reviews, and an agent's run, spend and session moments. An event a newer one has outdated is forgotten. Everything else (a grant, a revocation, a name, a visibility, a membership) stays kept as `authority: replay by hand` for the route above.

A replayed event applies as of now, after what its stream delivered since. A grant older than the agent's changes nothing, and a state event (a name, a profile, a plan, a cap, a chain, a visibility, a repository's facts) that a newer one of its kind has replaced is refused `409 superseded`, so a replay never sets one back.

The rest of this page is for whoever changes githost's storage.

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

- **Append only.** Never edit, renumber or remove an entry that has landed on main. Objects that applied it won't run it again, so an edit reaches only new objects, and the two drift apart without anyone noticing. A fix is a new entry. An aspect whose code is deleted keeps its entries, in `apps/repo/src/retired-migrations.ts`, with a last one that drops its tables: objects that applied them record them for good, every export of those objects names them, and a restore refuses a migration it doesn't know as a newer githost's (`apps/repo/test/retired-aspects.test.ts` fails on an aspect that leaves the list).
- **Schema, not data.** An entry changes tables: it adds, alters or drops them, and a column it adds has a default. githost runs no data migration over what an older release wrote. A change that would need one (a value computed from other rows, data moved between objects) is designed so it doesn't, or waits until it can.
- **One release at a time.** A release reads what its own entries made; nothing promises that the release before it can read the result. So a rename or a drop can land in the same release as the code that stops reading the old shape, and the way back is a backup, not a rollback.
- **Bounded.** An entry runs inside one object's start, so it may only do work bounded by that object's own rows: an ALTER, an index. Anything that reaches other objects, D1 or R2 runs in the object's alarm or through a queue, in pages, like any other growing work.
- **No guarded ALTERs in constructors.** No try/catch ALTERs or `pragma_table_info` checks: an entry runs exactly when it's needed, so it doesn't guard itself. No inline `CREATE TABLE` either: a table is made by its aspect's migration.
- **Exports follow the schema.** An export ([Backups](backup.md)) records every migration its objects had applied, and a restore takes it only where the target has exactly those for each aspect it restores. A new table that holds momentary or instance-bound state belongs in the export's not-exported list, with the reason. Retention follows the rows: a window on an exported object (a CI log, an artifact) counts from a time in a row, never from the R2 object's upload time or an R2 lifecycle rule. Restore re-uploads objects, which would restart such a window.

### D1

Each D1 database has one writer, and its migrations are numbered `.sql` files, recorded by file name in the database's own `d1_migrations`. `pnpm selfhost` applies them before it deploys the code that needs them; serve and the tests apply the same files themselves. The rules above apply unchanged.

### Durable Object classes

Cloudflare records each Worker's Durable Object classes. Deleting a class removes its namespace and every object's data permanently, with no trash, so a class is deleted only once nothing reads it and its data has moved or a backup holds it. Renaming a class keeps its data. Cloudflare doesn't roll a Worker back across a class's lifecycle change, one more reason the way back is a backup.

The Workers upload one at a time, and Cloudflare checks each upload against what's live at that moment, so a class leaves in two releases. In the first, the Worker that defines it keeps exporting it (a stub is enough) while every caller stops binding it. In the second, the defining Worker declares it `{ type: "durable-object", state: "deleted" }` in its exports. Cloudflare refuses an upload that drops a class without that tombstone, and an upload that drops or deletes a class another live Worker still binds. A refusal partway leaves the instance on two releases. So `pnpm selfhost`, `--plan` included, reads each Worker's live version after the build and walks the upload order, and it stops before anything is uploaded if any upload would be refused (`scripts/selfhost/drops.ts`).

Source: Cloudflare, _Durable Object class exports_ (developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), read 2026-12-11 and 2026-12-12.

### How upgrades are proven

Not across releases: githost keeps no compatibility with state an older release wrote. The gate proves that one release's data comes out whole and goes back whole. The `backup` suite (`tests/backup/run.ts`) serves the system, seeds it through its own API and git (users, agents, tokens, an org and team, repositories with branches and tags, issues, pull requests with reviews, branch protection, releases, statuses, check runs, a workflow run and a webhook), exports a repository and the whole instance with `scripts/backup.ts`, restores them on the same instance and onto a second, empty one, and compares everything it reads back.

**Next:** [Backups](backup.md): getting data out whole, and putting it back.
