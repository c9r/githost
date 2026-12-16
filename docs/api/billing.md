---
title: Billing
description: "Billing where the operator turned it on, and plans, usage and notices."
order: 21
---

# Billing

## Billing (only where the operator turned it on)

On an instance that runs paid plans with Stripe ([Billing with Stripe](../selfhost/deploy.md#billing-with-stripe-optional)), an
account's owner manages its plan on its pages: **Settings → Billing** for a user, the organization's
**Settings** for an organization (its owners). Everywhere else those pages show no billing. Paying is
a user's act, signed in on the web: there is no API for it, so no token or agent can start it.

- **Upgrade** goes to a Stripe Checkout Session for the plan. Stripe returns the user to the page
  they came from, with `?checkout=done` or `?checkout=canceled`. A plan that isn't sold is refused,
  and so is an account that already has a subscription (it changes plan in the portal).
- **Manage billing**, once the account has been through Checkout, goes to a Stripe customer portal
  session: the card, the plan, invoices, canceling.
- `POST /billing/webhook` takes Stripe's events, signed. It takes no githost credential.
  Responses: 400 for a bad signature, 429 past 60 deliveries a minute from one address (Stripe
  retries), otherwise 200 with `{received, outcome}`, where `outcome` is `queued`, `duplicate`,
  `ignored` or `refused`.

The plan in force is `GET /api/v3/user/plan`'s (below).

The plan changes asynchronously: a webhook is applied by the account's queue a moment after
Stripe's delivery is answered, so after Checkout the billing page may show the old plan for a
second or two.

## Plan and usage (plans, a githost extension)

Off unless the operator configures plans (`PLANS`; [Plans and limits](../selfhost/deploy.md#plans-and-limits-off-by-default)). Without them, every route here answers 404 and nothing below ever happens: no limits, no metering, no warnings. With them, the account that owns repositories (a user or an org) has a plan. An agent's repositories and runs count against its owner. The built-in `acceptance` org has no plan.

What a plan limits, metered only at the moments that cost money (never per API request, never on a read):

- **CI minutes**, per calendar month in UTC: each job's own run time, from its start to its end, rounded up to a minute per job, as GitHub counts Actions minutes. Charged when the run completes. The runner's idle tail is the operator's, not the account's.
- **Storage**: one figure for everything kept for the account's repositories:
  - **Counted:** live packs, release assets, CI artifacts and CI cache entries. An upload in progress counts at its declared size for 6 hours, so concurrent reservations count; after that, an abandoned upload no longer does.
  - **Not counted:** CI logs (kept 90 days, and nobody can predict their size), generated download archives (githost's own cache), records kept forever or archived to R2 (the ref log, issues, pull requests, reviews, run records), packs awaiting collection, and unfinished imports.
  - **Freeing it:** deleting a repository, a release, an asset, an artifact or a cache entry frees its bytes. Artifacts free them when they expire, and caches when they're evicted.
- **Repositories and agents**: counted when one is created, if the plan limits them (exactly, with no grace).

Pushes are never charged or refused for time. Clones and fetches are never charged.

**A plan's numbers are where warnings start, not a wall.** Past 80% and again past 100% of CI minutes or storage, the account is told:
- in its inbox, once each (CI minutes once a month; storage once per crossing): an `AccountNotice` thread, listed by `GET /api/v3/user/notices`;
- in `warnings` on its plan (below) and on the Billing page;
- in its repositories' headers, for their administrators (`plan_warnings` on `GET /api/v3/repos/{owner}/{repo}`).

Refusing starts only past the plan's number times the operator's grace (default 1.1, so 110%: `refused_at` below). Then githost refuses what would cost more, and keeps everything else working: clones, fetches, the API and the UI. Nothing stored is ever deleted, and a CI job already running always finishes. Each refusal says what's over, the numbers, and the fixes: the largest repositories to delete, the plan page to upgrade on, or the UTC date the month resets. The words are the same in git, in the API and on a check run:

- **Uploads** (storage). A release asset (`POST …/releases/{id}/assets`), a CI artifact or a CI cache entry is checked when it's reserved, at its declared size: past `refused_at_bytes`, it's refused before anything is stored. The asset gets a 403. An artifact's upload step fails with the refusal's text. A cache save is refused with it, and actions/cache warns and the job goes on.
- **Push** (storage only). Past `refused_at_bytes`, the push's discovery (`info/refs?service=git-receive-pack`) answers 403 `text/plain`, which git prints as `remote:` lines, before any pack is sent. A pack bigger than the room left is refused whole after it arrives: every ref gets `storage limit`, a `remote:` line says why, and nothing of it is kept.
- **CI.** Past `refused_at` minutes, a dispatch is never sent to a runner. Its run ends `failure` with a job titled "Not started: CI minutes used up" whose summary is the refusal. A dispatch with no run yet gets a failed check run, `githost/ci-minutes`, on its commit instead. Never silent.
- **Creating a repository or an agent** past the plan's count: 403.

In the API, a refusal is a 403 in GitHub's shape, and its `message` says all of this. A code a program
can act on, with the numbers as fields, is missing.

**The storage limit is soft under concurrent pushes, and by how much is bounded.** Each push is checked against the room left when it starts, and its pack is weighed into the account's total as it lands. Pushes in flight at the same moment, to any of the account's repositories, are all checked against the same room. Each one's pack fits that room, but together they can pass `refused_at_bytes` by up to one pack per extra concurrent push. Each pack is at most the room that was left, and at most the request body Cloudflare accepts (100 MB on Free and Pro zones). The next push sees the true total and is refused. CI minutes are exact: each charge is one serialized update in the owner's Account DO. Repository and agent counts are exact too.

**Deleting a repository with plans on** first tells the owner's account to stop counting its storage. If that can't be done just then, the delete answers 503 with `Retry-After`, the same as when its events can't be sent yet. Nothing is removed, and retrying is safe.

### `GET /api/v3/user/plan`, `GET /api/v3/orgs/{org}/plan`

The caller's plan and this month's usage. For an agent, its owner's. An org's plan is visible to its members, its agents and site administrators; anyone else gets 404. One Account DO call.

```json
{
  "account": "ana",
  "plan": { "name": "free", "label": "Free", "description": null, "price": null },
  "period": { "name": "2031-03", "start": "2031-03-01T00:00:00.000Z", "end": "2031-04-01T00:00:00.000Z" },
  "ci_minutes": { "used": 412, "included": 500, "refused_at": 550 },
  "storage": { "used_bytes": 204312, "included_bytes": 1000000000, "refused_at_bytes": 1100000000 },
  "repositories": { "included": null },
  "agents": { "count": 2, "included": null },
  "warnings": [
    { "code": "ci_minutes_warning", "level": 80, "message": "CI minutes 412 of 500 (82%) for March on the Free plan. Over 550, new CI runs are refused until April 1 (UTC). Upgrade to keep running." }
  ]
}
```

`included` and `refused_at` are null where the plan sets no limit.

### `GET /api/v3/user/notices`

The caller's account notices: a plan's warnings, and billing's news. These are threads with no repository (`repository: null`, `subject.type` `AccountNotice`, `subject.url` the page to act on), newest first, unread unless `all=true`. GitHub's notifications list (`GET /api/v3/notifications`) leaves them out, because GitHub clients expect every thread to have a repository. The thread routes (`PATCH`, `DELETE /notifications/threads/{id}`) and `GET /notifications/count` include them. They take your full credential: a fine-grained token is answered an empty list, with `X-Githost-Withheld: account`. One Inbox DO call.

### `GET /api/v3/admin/accounts/{login}/plan`, `PUT` `{"plan", "reason"?}`

Site administrators only (anyone else: 404).
- `GET` is the account's plan and usage (as above) plus `engine_minutes`: the git engine time this month's pushes kept running, min(minutes since that repository's last push, `ENGINE_IDLE_MS`) per push, at least 1. That's the operator's figure, never a limit and never shown to the account. It counts pushes only, so it isn't the whole engine bill. Engines also run for fetches the engine serves (shallow, filtered), merges, repacks, and code reads the engine serves (trees, blobs, history, archives), and none of that is in it.
- `GET` also has `assignment`: the plan set for the account, `{"plan", "source": "admin"|"stripe", "reason", "changed_at"}`, or `null` when it's on the configured default. The accounts backup records it ([Backups](../selfhost/backup.md)).
- `PUT` sets an account's plan to a configured one (422 otherwise). Setting the plan it already has changes nothing. A restore also gives `source` and `changed_at`, as `assignment` showed them. Billing (Stripe) sets plans the same way, from inside the account's DO. Usage this month is kept across a change, so a raised limit applies at once.

### `GET /api/v3/admin/accounts/{login}/places`, `PUT` `{"jobs"?, "sessions"?}`

How many workflow jobs and agents' sessions run at once for an account, across everything it pays for: 20 of each unless you set another number. Site administrators only (anyone else: 404).
- `GET` → `{"account", "jobs": {"places", "taken", "waiting"}, "sessions": {…}}`. `waiting` counts the repositories waiting to start jobs, or the sessions waiting to start.
- `PUT` takes a whole number from 0 to 10,000 for either or both; `null` goes back to 20, and one you leave out stays as it is. It answers as `GET`. Raising a number starts what was waiting. Lowering it stops nothing: what's running finishes, and nothing new starts until there's room.

That's the last page of the API reference. Back to the start: [Introduction](index.md).
