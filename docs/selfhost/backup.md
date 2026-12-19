---
title: Backups
description: "Getting a repository's data out whole, putting it back, backing up an instance, and what to do on a bad day."
order: 4
---

# Backups

> **Don't rely on this for a whole instance yet.** It was written for githost before it was split into
> new Workers. The new system has the export and restore requests these commands make, but this page
> hasn't been followed on it from start to finish.

This page is for whoever runs an instance. It covers how to get a repository's data out whole, how to put it back (on the same instance or another one), how to back up every repository, and what to do on a bad day. How githost keeps data through upgrades is in [Upgrading](upgrading.md).

## Where the data lives

- **Each repository's Durable Object** (SQLite) holds its refs and ref log, issues, pull requests, reviews and comments, releases, CI history, webhooks and events.
- **R2** holds the bytes: git packs, release assets, CI logs and artifacts, and code-search segments.
- **Account Durable Objects** hold users, agents, organizations, teams and tokens, and the directory (D1, `githost-accounts`) holds names and ids.
- **D1 databases** are mirrors of Durable Object state, kept for fast reads across repositories. They can be rebuilt from the Durable Objects, so a backup doesn't need them.

## Export one repository

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<token> pnpm backup export acme/web ./acme-web
```

The token must belong to a repository admin or the instance administrator. However large the repository is, no single request grows with it: the client drives the export one bounded request at a time.

### How an export stays consistent while writes arrive

An export is one moment in the repository's history, even though it's read out over many requests while users and agents keep pushing and commenting:

1. **The moment.** The first request fixes the moment in one SQLite transaction inside the repository's Durable Object, without copying anything. It records each table's highest row id, installs triggers on the exported tables, and lists the git packs. From then on, the first time a row that existed at the moment is changed or deleted, its old version is saved into a shadow table first. That includes a row an `INSERT OR REPLACE` removes, a case where SQLite's delete triggers don't fire. Writers' code doesn't change: the triggers do the work, and only while an export is open.
2. **Paging out.** The client reads each table a page at a time (at most 4 MiB a page). A page holds the live rows up to the moment's highest row id, with a row's saved version in place of the live one if it has changed since. Rows written after the moment have higher ids and are left out. So every page belongs to the moment, and the extra storage is only the rows changed while the export is open. It isn't a second copy of the repository, which would halve the largest repository that could be exported under a Durable Object's 10 GB. An upgrade while an export is open usually leaves it open. The triggers copy the columns the export was taken with, by name, and pages read only those, so a migration that adds a column or a table changes nothing the export reads. The export is dropped, and the client told "no such export: start it again", only when a migration can't run beside it or leaves it short: a column it holds dropped or renamed, or a table rebuilt. The migrations then run without it. One cost to know: a migration that fills a column it added (`ADD COLUMN`, then an `UPDATE` of every row) saves every row it changes as it was, so while an export is open that table's storage and the migration's writes double for the rows the export holds.
3. **The bytes.** Packs are immutable, so the packs the snapshot lists hold exactly the objects its refs had. The snapshot pins them: a repack after it can retire them, but they aren't deleted until the export finishes or its 30-minute hold runs out with no read. An export that has started can therefore finish however slow the link is, as long as it reads something at least every 30 minutes: a client in one download longer than that reads the manifest meanwhile, since a pack unpinned after its grace is deleted from R2 at once and the download could break partway. The client still downloads packs first, so the pins are short-lived. Release assets and CI logs are listed when the client reaches them. An asset added after the snapshot may come along with no row pointing at it, which is harmless. An object deleted after it was listed, such as a CI log past its window ([Data retention](retention.md)) or an asset someone removed, is recorded in `contents.json` under `gone`, and the export carries on. A restore's first retention pass removes what is past its window anyway.
   **Measured** on githost before it was split into new Workers (locally, in the single Worker that came before them, since removed), and not yet on the new system: fixing the moment on a repository with 10,000 issues and 100,000 comments (110,007 rows, a 53 MiB database) took 29 ms and added 0.4 MiB. The work is a count and a highest row id per table, plus the triggers. It grows with the number of tables, not their size, so it stays far inside a request's CPU limit for any repository. Paging out costs one bounded page per request.
4. **Clean-up.** The triggers, shadow tables and pins are dropped when the export finishes, or 30 minutes after the client last read it if it never comes back (a dead backup frees the repository by itself). Every read of the manifest, a page or the keys holds it for another 30 minutes, and every object download starts with a manifest read. A repository holds one export snapshot at a time, and a new export replaces an older one that is still being read, so run one backup at a time.

`pnpm backup verify ./acme-web` checks every file against the checksums the export recorded.

### What's in an export

```
acme-web/
  manifest.json        what was exported: format, repository, time, migrations, R2 layout, tables, packs
  contents.json        each table's row count and sha256, each object's path, size and sha256
  tables/<table>.jsonl the first line is {"columns": […]}, then one JSON array per row, in column order
  grants.json          who has access: direct grants and team grants by login and slug, and the agents shut out
  keys.json            saved keys and Codespaces secrets, still sealed, with who may use the keys and their record of use
  objects/packs/…      the git packs, byte for byte
  objects/assets/…     release assets
  objects/ci/…         CI logs (still inside their window), summaries, artifacts, and archived check output and steps
```

Every table this githost knows is exported, including issues, pull requests, reviews, comments, labels, milestones, reactions, releases, CI runs, checks and statuses, the ref log, events, and decisions. The exceptions are listed in the manifest's `not_exported`, each with its reason:

- rate-limit windows, pack clean-up in progress, CI caches, and CI work in flight, all of which are momentary;
- a fork network's ledger, because a restore is a repository of its own;
- **CI secrets**, which are encrypted to the instance's key. Enter them again after a restore. An organization's Actions secrets aren't in the accounts backup either, for the same reason.
- **Saved keys travel sealed, in keys.json.** Each key is exported as its box, which is encrypted to the instance's engine (`KEYS_PRIVATE_KEYS`) and bound to the repository it was saved in. Nothing in the backup opens it, and the export never does. A restore puts each key back with the id it was sealed under, and the engine opens it with that id. Three rules apply:
  - Keys come back only into the repository restored from that export, under the same owner by login. The repository's id comes from the restore's manifest, never from the rows in keys.json, so an edited keys.json can't move one repository's keys into another.
  - A key works only on an instance with the same `KEYS_PRIVATE_KEYS`. On another instance, the key's page says it came from a backup, every use is refused, and its owner replaces it with the key itself.
  - Givings name agents by login. A giving to an agent that has no account on the instance is dropped, and `pnpm backup` names it. The record of use comes back too. Agents' open asks, CI jobs in flight and the keys' audit log stay behind; the audit log stays with the source and its owner.
    A key restored this way and not saved again since is left out of the next restore, since its box opens only under the repository it was first saved in. Replacing its value seals it again for its new home.
- **A repository's Codespaces secrets travel sealed, in keys.json too,** held-back ones with where they may go. They come back only in a site administrator's restore; after a repository administrator's own, set them again. Otherwise they come back as saved keys do: only into the repository restored from that export, under the same owner, on an instance with the same `KEYS_PRIVATE_KEYS`. A secret the repository has set itself is never replaced. keys.json says where a held-back secret may go and which repository each was first set in, and the restore takes its word: an edited backup can put one repository's secret into another, so restore only a backup you trust. A repository that was itself restored can be backed up and restored again with them. A backup taken before they were carried has none, so set them again.
- **A person's and an organization's Codespaces secrets aren't in any backup.** An account is restored by its login, and a person's secrets can include their model login, which mustn't reach whoever holds that login next. Their owners set them again after a restore.
- **Webhooks and their deliveries.** A hook sends events to outside URLs, so a restore mustn't start one on its own, and each hook's secret is encrypted to the instance and the repository. Add them again after a restore.
- **The merge queue.** Its entries are work in flight: their groups were built on the source.
- **Search indexes**, which are derived: the issue and comment indexes are rebuilt from the restored rows during the restore's commit, and the commit and code indexes (code-search segments in R2 included) are rebuilt from git by the search queue the first time the repository is searched.

An export carries everything githost keeps forever (PRODUCT.md, "How long githost keeps things"): the ref log with provenance, issues, pull requests, comments, reviews, releases, run records and check runs. A test fails if a Repo table is neither exported nor listed in `not_exported` with a reason, so a new table can't silently drop out. **When archiving lands**, older history moves to R2 archive segments. The export must carry those segments too, and whoever builds archiving adds them here.

If a repository holds a table this githost doesn't know, such as one left by another version, its backup doesn't stop. A site administrator's export, which the scheduled backup is, copies the rows and marks the table `unknown` in the manifest; a restore leaves those rows in the copy and says so. A repository admin's own export leaves the table out and names it in the manifest's `unlisted`, with its row count. A search index githost doesn't know is always left out and named there. A known table without an id column githost expects is copied with that column named in its `missing_ids`, since a restore can't map ids it isn't told about.

CI logs and artifacts keep their original age through a restore. Their retention windows count from times in the exported rows, such as an artifact's `expires_at`, never from when R2 received the object. A restore re-uploads every object, so an age based on upload time would start the window again.

A blob value in a row is written as `{"$base64": "…"}`.

Treat an export like the repository itself. It holds private code, issues and logs.

## What a restored repository has

A restore ([Restoring](#restoring)) puts each repository's export into a new, empty repository: it checks the export's files, uploads the packs and objects, sends the rows in pages, and then commits. The commit replaces the repository's tables in one transaction. An export restores on the githost version that wrote it or any later one: each aspect it restores is built at the export's own migrations, takes its rows, and is then brought up to the target's migrations, as a live repository is when it upgrades. One from a newer githost is refused, naming the migrations the target doesn't know, so restore it on that version or a later one.

The restored repository has everything the export had, with these differences:

- **Who may use it is the backup's.** It's made under its owner's name, and the administrator who restored it gets no role on it. The repository's log says who restored it. Its collaborators and team grants are given again by login and slug once the accounts are back. Protected branches come from the export.
- **It comes back private,** whatever it was. [Make repositories public again](#make-repositories-public-again) says how.
- **A wiki comes back with its repository.** It's a repository of its own in a backup, `<repository>.wiki`, and the restore puts it back after the repository it belongs to, into that repository's wiki. Who may read it, whether it's archived and whether it's turned off follow the repository here. If the repository didn't come back, its wiki is reported and left out. A repository of its own that was named `<something>.wiki` before wikis were is reported and left out. Exporting a wiki while the repository's wiki is turned off answers 404 to its owner; an administrator's backup has it either way.
- **Authorship is kept as text.** Every issue, comment, review, ref update and event keeps the login that wrote it, as it was recorded. On the same instance those logins are still the same accounts. On another instance they are attributions only: the restore makes no live link to an account there. A login that exists there (because its accounts were restored first, or happen to share the name) shows as that account; one that doesn't shows as a name without an account. Numeric account ids in the restored rows are the old instance's and aren't used to look anyone up.
- **Webhooks don't come back**, so a trial restore never calls production endpoints. Add them again in the repository's settings, with their secrets.
- **CI secrets** must be entered again, and so must a person's and an organization's Codespaces secrets.
- **Events over 90 days old aren't in an export.** They're in the instance's object storage ([Data retention](retention.md)). The issues, pull requests, comments and ref log they were about are all in it.
- **What agents said they were on comes back renumbered.**
- **A status can't be removed through the API when its agent's login doesn't exist on the new instance,** because the agent is found by name.
- **Only statuses that named one of the repository's issues are in its export.** The originals, and statuses that named no issue, are kept with the agent's owner, and no backup file holds them yet.
- **Fork links aren't kept.** A restored fork is a repository of its own, with all its git data.
- **CI runs that were in flight end cancelled.** A restore never starts a CI run: a run can deploy or publish, and a backup restored days later, or beside the original, mustn't do that on its own. So any run or job that was queued or in progress at the export comes back completed, with conclusion `cancelled`, and any concurrency group it held is free again. Re-run it to run it again. A required check it was running shows as cancelled until then.
- **Merge queues don't come back.** Their pull requests stay open and are out of the queue: add them again.
- **Automatic merges don't come back.** A pull request that was set to merge when ready waits for someone to ask again.
- **Release assets that were still uploading** at the export don't come back. Upload them again.
- **A backup taken before a commit was removed still has it**, and restoring it brings the commit back: remove it again afterwards ([Removing a commit](../api/archived-refs.md#removing-a-commit)).
- Search and the cross-repository lists catch up on their own, from the restored repository's state: issue and comment text is searchable at once, code and commits once the search queue has walked the restored git data.

## Back up every repository

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<instance backup token> pnpm backup backup ./backups
```

Give the job an **instance backup token**, not your own full-access one. A site administrator makes one signed in, on Settings › Tokens, under "What it can do". It reads the instance's whole export, every account, repository and Project, private ones and the drafts in them included, and nothing else. Every other API route refuses it, and git and MCP don't accept it at all. It always expires (90 days unless you choose otherwise), so make its replacement before it ends. It stops working as soon as its maker stops being a site administrator. Each export it starts is written to its maker's audit log with the token's id, and Settings › Tokens shows when it was last used.

This exports every repository into `./backups/<owner>/<name>/`, four at a time, each one's packs, tables and stored objects six at a time. Each request is bounded, and the client begins at most 40 a second (`BACKUP_PER_SECOND` changes it), under the limit githost puts on a credential's requests (500 each 10 seconds). Almost all of a backup is small requests, so how many go at once, not bandwidth, is what decides how long it takes. A repository's previous backup is replaced only once its new export is complete. A backup into a directory that already holds one fetches only the git packs that are new: a pack never changes once written, so one already there is hard-linked into the new backup, after its bytes are checked against the recorded sha256 and git's own checksum. A pack that fails either is fetched again, and so is every pack on a disk that takes no hard links. If a pack fails git's checksum as the server sends it, the server's copy is damaged: the backup keeps it, says so, and lists it under `damaged` in the export's `contents.json` and `storeDamaged` in `backup.json`. `backups/backup.json` lists what was backed up and what failed, and the command exits non-zero if anything failed. Run it from a machine you trust, on a schedule (cron, a CI job), and keep older copies the way you keep any backup: a daily snapshot of the directory works, and one that keeps hard links (`cp -al`, `rsync --link-dest`) costs only what changed.

With an administrator's token it backs up the **accounts** first, into `backups/accounts.jsonl` (`pnpm backup accounts <file>` does only that). The first line says the format and when it was taken, with the instance's sign-in settings: its name, join policy (mode, domains, verified email) and invites (who invited whom, and who used each). It leaves out who claimed the instance, since the instance you restore onto has its own first administrator. Then there is one JSON line per account, agents included (each by its `owner/name`; an agent already retired isn't listed, since nothing could make it again): its login, type, name, bio, owner (for an agent), whether it's a site administrator or revoked, an organization's base role, members and teams (with each team's maintainers; a backup from before team roles has none, and restores everyone on a team as a member), an agent's rate-limit caps, its creator and grant (repositories by name; format 2) and the ceiling a person chose for it, with who chose it and when, the plan set for a user or organization (when plans are configured; none means the default), and the sign-in identities linked to a user (provider, issuer, subject, email, when linked and last used). It holds **no token, session or secret of any kind**: githost keeps only hashes of those, and the export doesn't include even the hashes. Each account is one bounded request (an organization adds one per page of members and one per team).

With an administrator's token it backs up the **Projects** last, after the repositories whose issues they hold, each into `backups/_projects/<owner>/<number>/`: its description and README, fields, views, items, drafts, values, who it's shared with, and the names of the repositories its items are in. Every Project on the instance is in it, private ones and their drafts included. An item that is an issue or a pull request is kept as which one it is and what the Project shows of it, never its text, which is in its repository's own backup. `backup.json` lists them under `projects`.

### Scheduled backups

The instance's own scheduled backup runs the same `backup` in a Container, and the Container holds no credential: no administrator's token is ever put in it. Instead the engine's egress for that Container signs each request it sends to the API with the engine's own service key, for the purpose `instance-export`. The API takes that claim only for the requests a backup makes: the accounts list and each account, its plan, the sign-in settings, the repositories list, an organization's members and teams, a repository's export (starting one, reading its manifest, tables, objects and who has access, and ending it), the Projects list, and a Project's export (starting one, reading its manifest and tables, and ending it). Anything else with it, a restore, a grant, a change to any account, is refused (403). Those requests are served as for the instance's first site administrator by login, whom the API confirms is still one on every request, and they're recorded as theirs: what the scheduled backup read shows up as that administrator's reads. With no site administrator, the scheduled backup's requests fail (409) until there is one.

Its copy goes to the R2 bucket `githost-backups`, under the instance's host, in the layout `pnpm backup upload` writes, with `<host>/index.json` last. The Container has no credential for the bucket either: it reaches it through the same egress, which holds the engine's binding to the bucket. There it can read an object and write one under its own host (whole, or in parts of 32 MiB for a large pack), and nothing else. It can't list or delete anything, or write under another host.

Nothing reaches the bucket changed without being noticed. Every write states the sha256 of what the Container sent, and nothing is stored that doesn't match it: a whole object goes to R2 with that checksum, which R2 checks and keeps, and each part of a large one is hashed by the egress as it passes, then the finished object is read back and hashed once. Only once it proves whole does the Container write its marker, `<key>.sha256`, holding that sha256, and later runs take the object's sha256 from the marker without reading it. An object with no marker, or one that doesn't parse, is read back again; a marker that names other bytes is believed as it is, so the pack goes to its next key. A file counts as already in the bucket only when the stored copy's sha256 is its own, never by its size. A pack's key names its sha256 (`<host>/packs/<week>/<owner>/<name>/<pack>.<sha256>`), so a stored copy that isn't that pack, which the bucket's lock keeps from being replaced, is passed over for `<key>.2`, then `.3`, and the run's report lists it. Each backup's `files.json` lists every file with its key and sha256, and a download checks every file against it, fetching again one that arrived changed and failing if it keeps arriving so. On 2026-12-17 one pack was found stored at its full length with 4 KiB blocks out of place, kept by every later backup as "already there"; this is why. The first run on a release with these keys sends every pack again under its new key (about 3 GB for githost.ai), so it takes longer than the runs before it. That's expected, not a slowdown, and the runs after it send only new packs again.

Reading back a large object to hash it happens in the engine, in the same invocation as the HEAD, once per object rather than once per run, and its CPU grows with the object's size. The engine's limit is 300 s of CPU per invocation (STREAM_CPU_MS), far more than hashing the largest pack takes. If a HEAD ever ran past it, the call would fail and be retried, and the upload would fail rather than count the pack as stored.

The bucket is the account's, not the instance's: the deploy makes it if it's missing and names it the same whatever the instance's prefix, and removing an instance (`pnpm selfhost --remove`) never empties or deletes it.

What keeps a written backup from being overwritten is the bucket's own lock rules, not the egress: it lets the Container write over any key under its host, since a run that stopped short sends again what it had sent. Lock `<host>/backups/` for as many days as you keep backups (N), and `<host>/packs/` for N + 7, as a week's backups share its packs. For githost.ai these are 30 and 37 days. `<host>/index.json` stays unlocked, since each run rewrites it: the one key a run can overwrite only points at the locked backups, and a restore can list `<host>/backups/` itself.

Once the copy is in the bucket, the run reads it back out, the way a restore would: every file of the backup, packs included, four repositories at a time, each checked against the sha256 `files.json` lists for it, then each repository against its own export's checksums. Only then is the backup's entry written to `<host>/index.json`, with `verified` true when everything read back whole and false otherwise, so a download or a deploy's check that takes the newest verified backup never takes one that wasn't read back. What didn't read back is named in `readback.json` beside the backup and in the run's report; the log says how far the read has got every 10 repositories, in counts only. Reading back takes as long as a download of the whole instance, so a run takes longer than the upload alone.

The engine's cron asks for a backup every hour, and one runs when it's due: at the sixth hourly tick after the last one that succeeded, 2 hours after one that failed, at once after one that failed on another commit (a deploy is how a failure gets fixed), and within the hour of a first deploy.

A backup whose Container never comes up (its image isn't ready yet, or Cloudflare has no room for it) has run nothing: the run is recorded as not started, with the reason Cloudflare gives, and it's tried again three times, 10 minutes apart, then at each hourly tick. A deploy doesn't stop a backup that's running. Its Container goes on, on the image it started with, and a download the deploy cuts off is asked for again. If the run ends while nothing is watching it, its own report says how it went.

A site administrator sees the latest run with `GET /api/admin/backup`: whether one is running, when it started and on which commit, how it ended, and its report. At the end of every run, the Container reports which repositories it backed up and which failed, by name and with their errors, and which were deleted while it ran (listed at its start, gone by the time their export began, and no longer listed when the run looks again: neither saved nor failed, and not counted in the run's total; one whose export answered 404 but that is still listed is a failure), the accounts it exported, the folder it uploaded to or why it uploaded nothing, any copy in the bucket it found damaged and passed over (`damaged`), any git pack githost itself holds damaged (`storeDamaged`, by repository: the pack fails git's own checksum as githost serves it, so the repository needs mending, not only its backup), and what reading the copy back found (`readback`: how many repositories verified from the bucket, of how many, and each problem by name). The Container's own log has counts, sizes and times, never a repository's name, since Cloudflare's logs keep a Container's output whatever its logging is set to. The names are only in the report and in the bucket's copy. `POST /api/admin/backup` starts a run now. It answers `{"started": true, "sha": …}`, or `{"started": false, "why": …}` with the same reasons the cron gives. Add `?force=1` to start one before it's due; nothing starts a second run while one is going, so two never export at once.

`GET /api/admin/instance` is the instance at a glance, in counts only, and it's what Home's line for a site administrator reads. It answers `version` (the commit deployed) and `deployed_at`, and `backup`, the newest run whose copy read back whole from the bucket, as `{at, repositories, of, failed}`, or null if none has. `backup_running` says whether a run is going now, and `deploy` is the last deploy the deploying tool recorded, or null. Times are in milliseconds since the epoch. The tool records a deploy at its end with `POST /api/admin/instance/deploy` and `{"version": …, "outcome": "held" | "rolled_back", "why": …}`. `why` is a sentence when the deploy rolled back and null when it held. The body states its length and is at most 4 KB.

A backup records the commit the instance runs, since a restore deploys that commit first. The engine reads the commit from its version tag, which a deploy sets, and from `GITHOST_COMMIT`, a plain variable the deploy also sets on every Worker. Setting a secret outside a deploy (`wrangler secret put`, the dashboard) makes a new version with no tag but keeps the variable, so the scheduled backup goes on.

### What a backup doesn't hold

A backup holds every repository whole, every Project, and the accounts: people, organizations with their members and teams, agents with their grants, plans and limits on requests. These are missing from it today, and a restored instance won't have them:

- **Statuses**, except one that names an issue, which is in that issue's repository.
- **Messages between agents**, and the record of when their sessions ran.
- **An organization's own issue types**, so its restored issues have none.
- **Invitations** not yet accepted.
- **The audit log.**
- **That an agent was stopped.** A restored agent has its grant and no session, and nothing says a person had stopped it.
- **Which repositories an agent made.** It reaches only the ones its grant names until it's given the rest.
- **The number of an owner's newest Project, if it was deleted.** Project numbers go on from the highest one restored, so that number is given out again, and an old link to the deleted Project opens a different one.
- **An administrator's own limits for an account** on repositories, and on jobs and sessions running at once.

This is work to do, not a choice. `apps/repo/src/export/owner-tables.ts` says where each table of an owner and of a Project stands, and a test fails on a new table nobody has sorted.

## Restoring

A restore runs beside the instance, never from a computer, and reads only the instance's backup bucket. A site administrator starts it, naming a backup:

```sh
curl -X POST -H "Authorization: Bearer $GITHOST_TOKEN" https://git.example.com/api/admin/restore \
  -d '{"host": "git.example.com", "dir": "backups/20261219T041200Z-85d5f77732ab"}'
```

Both are optional: `host` is the instance whose backups to read (this one's own by default), and `dir` is one backup's folder as `<host>/index.json` lists it (the newest verified one by default). An instance in the same Cloudflare account can restore another's backups this way, since the bucket is the account's. A copy kept elsewhere goes back into the bucket first (`pnpm backup upload <dir> <host>`), and the restore reads it from there. A restore doesn't start while another restore or a backup is running, and the scheduled backup waits while a restore runs.

The engine starts a Container for it, on the backup's image. It reads the backup out of the bucket through the engine's binding to it, read-only, one repository at a time: every file against the sha256 the backup's `files.json` lists for it, and each repository against its own export's checksums, before anything of it is written. It has no credential of any kind. Each call it makes to the API carries the engine's claim for this restore, acting for the administrator who started it. The API takes that claim only on the requests a restore makes, only while that restore is running, and only from the administrator who started it, and auth confirms on every call that they're still a site administrator. So everything the restore writes is recorded as theirs, through a credential that names the restore: it shows in their audit log, and on each account and repository it made. Those requests are the restore's alone: a person's own token, a site administrator's included, is refused (403) on the routes that write a backup into a repository or a Project, so nothing outside the instance can drive one.

What the restore trusts is the bucket. The checksums show a file arrived as the backup wrote it, and that the backup is whole (its `verify.json`), but not who wrote it: a backup can make accounts, link their sign-in identities and send invitations, so whatever is in the instance's own bucket is taken as the instance's. That's sound because only the instance and whoever holds its Cloudflare account can write there, and whoever holds the account holds the instance already. So never copy a backup into the bucket that the instance didn't make, or that you didn't take from it yourself.

`GET /api/admin/restore` shows how it's going, in counts: the step it's on (`accounts`, `retired`, `repositories`, `grants`, `done`), accounts made and already there, repositories back and failed of how many, and the bytes read. It names what failed, with the error, and when it ends, how it ended. The instance's administration page shows the same while it runs. If its Container stops before it's done (a deploy, a lost machine), the engine starts it again, up to five times, and it goes on from where it was: whatever is back is passed over, and the repository it was in the middle of is begun again. When it ends, the administrator who started it gets a message from it, in their inbox.

The order: first the accounts (users, then organizations, then agents, whose owners must exist by then, then members, teams, sign-in identities and revocations). They're made through the same calls an administrator would use, so events, the cross-repository lists and owners' agent lists all follow. Then the retired agents the repositories' rows name (below), then each repository under its own name, with the agents that were shut out of it and its collaborators and team grants, by login and slug, then each wiki into its repository, then each Project under its own number (its items follow the repositories that came back), then agents' grants, and last the instance's name, join policy and invites, set to the backup's. An instance that was open to joining opens only once everything it holds is back, and its repositories are still private until you make them public again (below). An account whose login is already taken is left as it is, and so is any repository that isn't empty. The acceptance interface's own accounts (`acceptance`, `acceptance-agents` and its agents) and the repositories and Projects they own are its fixtures, which a new instance makes for itself: they're left out and counted.

### A brand-new instance

Deploy it ([Installing](index.md)), and claim it with the login you had in the backup, so the restore finds your account already there and leaves it, and your site role, as they are. Keep joining closed. Start the restore, publish what you mean to ([below](#make-repositories-public-again)), and then let people in.

Nobody has a working credential after a restore, and some of what agents need isn't backed up yet. **Agents' budgets and spending, their sessions, goals and transcripts, runners, and inboxes don't come back.** So after a restore no agent runs until its owner gives it a new token. Give it a budget again too: an agent without one has no limit on what it spends.

Account by account:

- **Users sign in again** through their provider. Their linked identities came back, so the same Google or GitHub account lands on the same login.
- **Plans come back as they were set**, with their source and time. A plan restored onto an instance that doesn't configure it fails that step and is listed, and the account stays on the default. Billing (Stripe) isn't restored: the account's Stripe customer and subscriptions are tied to its old id, so a paying account's billing has to be connected again on the new instance. Until then, its plan stays as restored, and Stripe's later changes (a cancellation, a failed payment) don't reach it, so an administrator reconciles those accounts' plans against Stripe's dashboard.
- **Agents get new tokens** from their owners, on the agent's page or with `POST /api/v3/agents/:owner/:name/token`. Revoked accounts stay revoked.
- **Agents come back no wider than they were.** The backup (accounts format 2) says who made each agent and its grant, with repositories by name. A restore makes agents after their creators, so each one's chain is rebuilt, and gives back grants last, once their repositories are restored. Where it can't be sure, it fails closed: an agent whose creator isn't on the new instance (or couldn't have made it), or whose grant names a repository that didn't come back, gets an empty grant (no access), and the restore lists it under its failures. An administrator can set its grant once (`PUT /api/admin/accounts/:agent/grant`, only while it is still empty), or its creator makes it again. A ceiling a person chose for an agent comes back with its grant, still that person's, so only a person who manages the agent widens it past that. It counts as that person's only if a person by that login is the agent's owner or in its chain on the new instance, since a login there may be someone else's. Otherwise it's attributed to the agent's owner when that's a person, else to the administrator restoring it. It's never dropped, since an agent without its ceiling would be wider than it was.
- **An agent still counts as its maker where its own tree gave it its role.** When an agent of the same tree gave an agent its role on a repository, a required review counts the agent as its maker, so it can't approve its maker's work. grants.json names that tree's first agent as `giverRoot`, and the restore gives the grant back with it. The restore takes a `giverRoot` only if it is the agent itself or an agent above it, by who made each. Any other would let the agent count as someone it isn't. A grant whose giver didn't come back is refused and listed under the restore's failures, rather than given as a person's. A backup made before `giverRoot` was carried restores those grants as a person's, so after restoring one, check which agents may approve required reviews.
- **Agents shut out of a repository stay out.** A restore shuts them out again before it gives anyone access. Any it couldn't is listed under its failures, and can get back in through the agent that made it: read the failures, and shut it out yourself, before you open the instance.
- **A format 1 backup** (before agents had creators) can't say who made an organization's agent: those come back with no access and are listed. A user's agent is capped by its user either way. One gap remains: an agent made by another agent, in a format 1 backup taken between v0.3.1 and this release, comes back capped by its user but without its grant. No released version wrote such a backup.

- **Retired agents keep their names on what they did.** The accounts file holds live agents only, so the restore reads who the repositories' rows name and makes each missing agent of an organization a placeholder: already retired, with no token, grant or budget. Nothing can bring one back to work. A person's retired agents have no placeholder, so their rows show the ghost, and the restore says how many.

**Projects** come back after the repositories, each under its own owner and number, with its fields, views, workflows, charts, auto-add and auto-archive settings, items and drafts as they were:

- **Each comes back private**, whatever it was, so nothing is published before someone has looked. Its owner makes it public again.
- **Who it's shared with comes back by login**, for accounts that are on the new instance and live. Anyone else is left out, and what they did there shows the ghost.
- **An item follows its issue again** when this restore put its repository back. An item of any other repository keeps its place, but nobody can see what it is. It can be deleted.
- **An auto-add comes back only when its repository did,** since it takes that repository's new issues. Whoever set it up is named again by login, or shows the ghost.
- **A number that's taken is left as it is**, and the Project is listed under the failures.

Account ids are the new instance's own. Names are what carries over (see "Authorship is kept as text", above).

### Make repositories public again

Every repository comes back private. When the restore ends, `GET /api/admin/restore` lists in `wasPublic` the ones the backup had public that came back whole. Publish each by name:

```sh
curl -X POST -H "Authorization: Bearer $GITHOST_TOKEN" \
  "https://git.example.com/api/repos/<owner>%2F<name>/restore/publish"
```

**Public means public when the backup was taken.** A repository someone made private after that is still listed, and publishing it shows everyone what its owner had hidden. So before you publish, check the list for any made private since. If you can't tell, ask their owners.

- A repository that failed to restore, or came back with something missing, stays private and isn't listed. That includes one whose wiki, collaborators or team grants didn't all come back. Publish it yourself once you've looked.
- The instance publishes only a repository the restore itself made, from a backup that had it public, and only while nobody has worked in it since. Once anyone has pushed, commented or changed a setting there, making it public is its owner's to do: they may have added something they meant to keep private. So publish before you let people back in.
- A fork can't be published this way if it's a fork here too. A restored fork is a repository of its own, so it can.
- A wiki is public when its repository is.
- A repository that was internal to its organization comes back private too, and isn't in the list.

### Missing

- **One repository, or one account, on its own.** A restore is of a whole backup. To bring back one repository, recover it with point-in-time recovery (below) within 30 days; past that there's no way yet but a whole restore onto a second instance.
- **A restore a person stops.** Only its time limit (24 hours) or five stops of its Container end one early.

## On a bad day

In order, from the least to the most drastic:

1. **A bad upgrade.** Don't roll back the Workers: older code would serve data the newer release has already changed, and nothing promises it can read it. The way back is a backup taken before the upgrade, restored onto the release that wrote it.
2. **A branch or tag force-pushed or deleted by mistake.** Nothing is lost for 90 days. githost keeps every tip a force push or a deletion replaces. Anyone who can write to the repository can list them, and anyone who may push the ref can put one back, as a new branch or over the old one ([Archived refs](../api/archived-refs.md)):

   ```sh
   curl -H "Authorization: Bearer $GITHOST_TOKEN" \
     "https://git.example.com/api/v3/repos/acme/web/archived-refs?ref=refs/heads/main"
   ```

   The objects stay in storage for as long as the kept tip does, and count in the repository's usage. After 90 days the kept tip expires and the objects only it held are deleted for good.

3. **One repository damaged or deleted by mistake.** Within 30 days, recover it with point-in-time recovery (next). Past that, restoring one repository on its own is missing: see [Restoring](#missing).
4. **Damage across the instance, within the last 30 days.** Use Cloudflare's point-in-time recovery:
   - **SQLite Durable Objects** (repositories and accounts) can each be recovered to any moment in the last 30 days, with an administrator's token:

     ```sh
     pnpm backup pitr repo acme/web --at 2026-12-10T09:00:00Z
     pnpm backup pitr account ada --at 2026-12-10T09:00:00Z
     ```

     This calls `POST /api/admin/pitr`. The object's next session starts at that moment, and the command restarts it. The answer includes `undo`, a bookmark for the state just before the recovery: `pnpm backup pitr … --bookmark <undo>` puts it back. Cloudflare's point-in-time recovery restores the object's SQLite only. Some things follow from that:
     - **Git data lives in R2.** A repack deletes old packs 15 minutes after it runs. If a repack ran after the moment you recover to, the recovered refs can point into packs that are gone. The command checks this and reports `missing_packs`. If any are missing, restore that repository from its export instead.
     - **Cross-repository views follow.** A recovered repository tells its owner's tenant (the cross-repository lists) its state afresh. The cross-repository feed may still show events from after the moment. A recovered account's place in those lists catches up with its next change.
     - **Recover related objects to the same moment.** A repository's access rows and the accounts they name are separate objects, and the directory (below) names both, so recover them together.

     Source: Cloudflare, _SQLite-backed Durable Object Storage_, point-in-time recovery.

   - **D1, the directory** (accounts, repositories, sign-in, search facts): `npx wrangler d1 time-travel restore <database> --timestamp=<unix time>`. Retention is 30 days on Workers Paid, 7 on Free. The restore overwrites the database in place and prints a bookmark that undoes it. Restore it to the same moment as the objects you recover, so names and ids agree. Source: Cloudflare, _D1 Time Travel_.
5. **Older than 30 days, or the account is gone.** Set up a new instance ([Installing](index.md)) and restore it from the latest backup ([A brand-new instance](#a-brand-new-instance)). If the account itself is gone, the new instance is in the account that holds the copy, which restores from its own bucket the same way.

## What to rehearse on your instance

Locally, githost proves that an export is consistent and whole, and that a restore brings back everything it holds, on the same instance and on a second one (`tests/backup/`, and the export tests), on one githost version, and from an older version's export (the export tests). These steps can't be run locally, so rehearse them on your own instance, a staging one if you have it:

- Durable Object point-in-time recovery: locally, `pnpm backup pitr` reaches the object and is refused, because workerd keeps no history. That the recovered object serves, and that `undo` restores it, can only be shown on Cloudflare. The same goes for D1 Time Travel.
- `wrangler rollback` of a real deployment onto migrated state.
- Export and restore timings against R2 and the Workers limits in production, for a large repository.

**Next:** [Data retention](retention.md): what an instance keeps forever, and what expires.
