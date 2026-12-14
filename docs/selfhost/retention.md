---
title: Data retention
description: "What githost keeps forever, what expires and when, and how a store's growth shows."
order: 5
---

# Data retention

This page is for whoever runs an instance: what githost keeps, for how long, and how you'll see a store growing before it's full.

Each Durable Object's storage, and each D1 database, holds at most 10 GB. Anything that grows forever eventually fills its object. So githost follows one rule:

- **The record of who did what, and the work itself, are kept forever.** That covers the ref log and its attribution, issues, pull requests, reviews, comments, releases, and run records.
- **What only notifies or helps debug expires.** When it's gone, the answer says so. Nothing goes silently missing.

## Windows

| What | Kept | After that |
|---|---|---|
| Events waiting to go to the queues (the outbox of each repository and organization) | 7 days after they're sent. That's longer than the queues retry. Unsent events are kept until they're sent. A repository also keeps the events of its event list (`GET /api/v3/repos/:owner/:repo/events`) for up to 90 days: the newest 300, with payloads whole, as on GitHub. Events the list doesn't show, such as check runs, aren't counted among the 300 and go after 7 days. | Deleted. Webhooks and notifications have their own copies, and the feed keeps its slim one. |
| The event feed (`GET /api/events`, `GET /api/repos/:repo/events`) | 90 days, by the event's `at`. Each row is slim, about 300 bytes: who did what, where, with nested objects cut to what identifies them (`id`, `number`, `login`, `title`, `state`, `sha`, `ref`, …), text cut to 280 characters, lists to 5 items (the first four and the last) and `notify` to 20 participants. The whole payload is the repository's (`GET /api/v3/repos/:owner/:repo/events`, for its newest 300). | Deleted. A cursor older than the window gets `410` with the oldest `cursor` still good: read the current state, then follow the feed from that `cursor`. |
| Pull requests in cross-repository lists (`GET /api/pulls`, Home) | Open ones always. Closed or merged ones for 90 days after their last update. | Dropped from cross-repository lists only. The pull request itself is kept forever in its repository, and its own list still shows it. |
| CI events (`GET …/actions/events`) | 90 days, as the event feed. | Deleted. A cursor older than that gets `410`: read the current state (`GET …/actions/runs`), then start again without `after`. |
| Webhook deliveries (the request and response, for redelivery) | 30 days after `delivered_at`, and at most the last 500 per hook. Stored bodies stop at 64 KB, followed by a marker that says so. | Deleted. The hook's `last_response` stays. A cut request is redelivered by rebuilding it from its event while the repository keeps the event (7 days, or up to 90 for its newest 300). After that the redelivery answers `422`. |
| CI job logs (R2 `ci/{key}/logs/<job>`) | 90 days after the job's `completed_at`, as on GitHub. A repository can shorten it (`PUT …/actions/permissions/artifact-and-log-retention`). Live parts go after 7 days under a bucket lifecycle rule. They're never exported. | Deleted. The log answers `410`, and the job's `log.expired_at` says when it expired. The run, its jobs, conclusions and check runs are kept forever. |
| Check run annotations | With the log: 90 days after the check run's `completed_at`, or the repository's shorter setting. | Deleted. `output.annotations_count` still says how many there were, `output.annotations_expired_at` says when they went, and `…/annotations` answers `410`. |
| CI artifact rows | 90 days after the artifact expired (`expires_at`) or was deleted. Its zip goes when it expires. | Deleted from the list. |
| CI cache rows | 90 days after the entry was evicted or deleted (`deleted_at`). An upload that never finished: 1 day after it began. | Deleted. |
| An agent's ended sessions (`GET /api/v3/users/:login/sessions`) | The newest 200 ended sessions per agent, whatever their age. Live sessions are always kept. | Deleted, a few at a time as new sessions start. The list says from when, in `pruned_before`. Their transcripts follow the transcripts' own window. |
| A runner's finished jobs (`GET …/runners/<id>`, its newest jobs) | The newest 200 done jobs per runner. A runner's queue also forgets ended sessions 30 days after they ended. | Deleted, 20 at a time as jobs finish. The runner's page says from when, in `jobs_pruned_before`. |
| A device's Web Push queue | At most 50 pushes waiting per device. A device past that gets the newest; a summary push counts what's waiting. | The oldest waiting pushes are dropped; the notifications themselves stay in the inbox. |
| Deleting CI caches by key (`DELETE …/actions/caches?key=`) | Not a window: one call deletes at most 1000 matching caches. | The answer's `remaining` says how many still match: call again until it's 0. |
| Notification threads | 5 months (152 days) after their last update, read or not. | Deleted. |
| Personal access tokens, once revoked or expired | 90 days after they ended (the earlier of `revoked_at` and `expires_at`). | Deleted. They had already stopped working. Sessions are deleted as soon as they expire, when new ones are made. |

## Kept forever, moved out of the row

| What | Where it moves | How it's read |
|---|---|---|
| A check run's `output.text`, 90 days after `completed_at`, and a job's `steps` when they're over 8 KB | R2 `ci/{key}/checks/<id>.json`, which is exported. The row keeps the name, title, summary, conclusion, times and ordinary steps. | `GET …/actions/jobs/:id` and `GET …/check-runs/:id` read them back in one R2 get. Lists show `output.text: null`, and `steps: []` for the rare oversized steps, with `archived_at` saying when they moved. |

## How it works

- **Each window counts from a time stored in the row,** such as an event's `at`. It never counts from when an object was uploaded to R2 or from a bucket lifecycle rule. A restore uploads every object again ([Backups](backup.md)), so an upload time would restart every window.
  - For the same reason, a restored repository keeps its rows' original times. Anything already past its window goes on the first pass after the restore.
- **A Durable Object's alarm does the deleting, one bounded page at a time.**
  - A page is at most 2,000 rows of the object's own SQL.
  - It walks the oldest rows first and stops at the first row still inside its window.
  - If a page fills, the alarm comes back at once. Otherwise it comes back when the oldest kept row falls due.
  - The next due time for each window is in the object's `_retention` table, made by its `retention` migration. That table is scheduling state and isn't exported: losing it costs one early pass.
- **An export carries what's still inside its window,** wherever it's stored.

## Seeing a store grow

What's kept forever still grows. Each kept-forever store has a path for when it gets big: archiving older rows to R2, or splitting across objects. Each path triggers at 2 GB.

So every SQLite-backed Durable Object that writes checks its size when its alarm runs: the Repo, Account, Inbox and Tenant DOs. Past 2 GB each logs a warning, at most once a day, like this:

`storage: Repo DO acme/web holds 2.10 GB of SQLite (warning at 2 GB; the cap is 10 GB; see docs/selfhost/retention.md). Largest tables by row count: ref_log ≈9,800,000, …`

A store's approach shows in the logs long before it reaches the cap.
- Durable Object SQLite has no `dbstat`, so tables are ranked by row count, read from `MAX(rowid)`.
- When it last warned is kept in the object's key-value storage.

The directory database (`githost-accounts`, D1) has its own trigger: past 5 GB, half of D1's 10 GB limit, its writes log `storage: DB_ACCOUNTS holds … bytes (past …): plan its split`, at most once a day per Worker isolate, from the size D1 reports with each result. The split is by tenant (program `projects/platform/notebooks/registry-design.md`, "The later split").

**Next:** [Deploying](deploy.md): the reference behind it all, for when you need to know what runs where. When something goes wrong, [Troubleshooting](../using/troubleshooting.md#running-your-own-instance) has what each error means.
