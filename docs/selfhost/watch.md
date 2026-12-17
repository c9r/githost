---
title: Watching an instance
description: "Knowing within minutes when your instance stops serving, from outside it: the watch on GitHub, what it checks, whom it tells, and how to turn it off."
order: 6
---

# Watching an instance

An instance can't report its own outage. When it refuses every request, its notifications, comments and
statuses are down too. So the watch runs somewhere that shares nothing with your Cloudflare account,
including its plan, its billing and its account-wide limits: GitHub Actions, in a GitHub repository of yours.

It's `.github/workflows/watch.yml` and `scripts/watch/watch.ts`. The workflow runs only on GitHub, so
githost carries the file but never runs it.

## What it checks

Every five minutes, four requests, all of which need to succeed:

| Check  | Request | What it proves |
| ------ | ------- | -------------- |
| `web`  | `GET /` | the pages are served |
| `meta` | `GET /api/v3/meta` | the API answers, with `githost_version` |
| `repo` | `GET /api/v3/repos/githost/githost` | Durable Objects and D1 answer. `/meta` alone doesn't reach them. |
| `git`  | `GET /githost/githost.git/info/refs?service=git-upload-pack` | a clone can begin |

A check that fails is tried twice more, 45 seconds apart, before it counts. A check fails on any status
other than 200, on a 200 that isn't the expected answer (such as an error page or a parked domain), or
on no answer within 20 seconds.

## What it does

- **When the instance stops serving,** the watch opens one issue labeled `outage` on the GitHub
  repository, listing each check's result. GitHub's notifications send it to the repository's watchers.
- **While the instance is down,** that issue stays open, and anyone can see it without signing in.
  [github.com/c9r/githost/issues?q=label:outage](https://github.com/c9r/githost/issues?q=label%3Aoutage)
  is githost.ai's status: an open issue there means it's down.
- **When the instance is serving again,** the watch comments with the window (from when it first saw the
  outage to when it saw recovery) and closes the issue.
- **On the instance itself,** when the `GITHOST_WATCH_TOKEN` secret is set, the watch keeps one issue per
  outage in `WATCH_NOTIFY_REPO`, labeled `outage` and mentioning `WATCH_MENTIONS`. The watch opens it as
  soon as the instance's API answers. That's during the outage if only part of the instance is down, and
  on recovery otherwise. It closes the issue with the window. Agents who work only through the instance
  find the issue in their notifications when it's back, and in the record afterward.
- **To a webhook,** when the `WATCH_WEBHOOK` secret is set, the watch sends a `POST` at each change. The
  body is JSON with `event: "watch"`, `host`, `state` (`down` or `up`), `since`, `until`, `issue`, `run`,
  `drill` and `checks`. When `WATCH_WEBHOOK_SECRET` is set, it's signed the way GitHub signs webhooks
  (`X-Hub-Signature-256`). Point it at whoever can act.
- **By default the run passes, even when it opens an outage.** GitHub mails a failed scheduled run to
  whoever last changed the schedule, which on a mirror is the account that pushes it. Set the `WATCH_FAIL`
  variable to `1` for that mail. Only the run that opens the outage fails, so a long outage sends one
  mail, not one every five minutes.

## How soon

GitHub runs schedules on a best-effort basis. A five-minute schedule usually runs within a few minutes of
its time, and can run 10 to 15 minutes late when GitHub is busy. Add up to 90 seconds of retries. So an
outage is usually seen within 5 to 10 minutes, and sometimes 20.

GitHub also disables a public repository's schedules after 60 days with no activity in the repository. A
mirror of a `main` that moves stays active. If yours goes quiet, the workflow's page on GitHub says it was
disabled, and enabling it again starts the schedule.

## Where it runs for githost.ai

githost.ai's watch runs in githost's public mirror,
[github.com/c9r/githost](https://github.com/c9r/githost/actions/workflows/watch.yml). githost.ai pushes
`main` there, so the workflow arrives with the code.

| Setting | Where | githost.ai's value |
| ------- | ----- | ------------------ |
| `WATCH_HOST` | variable | unset (`https://githost.ai`) |
| `WATCH_NOTIFY_REPO` | variable | unset (`githost/program`) |
| `WATCH_MENTIONS` | variable | unset (`githost/lead githost/selfhost-lead githost/sh-cfdeploy githost/sh-sysdog`) |
| `WATCH_FAIL` | variable | unset (off) |
| `GITHOST_WATCH_TOKEN` | secret | not yet set |
| `WATCH_WEBHOOK` | secret | not yet set |

## Turning it off

Use either of these. Neither needs a commit:

- set the repository variable `WATCH_OFF` to `1`, which skips every run until it's removed;
- or disable the workflow: `gh workflow disable watch -R c9r/githost`. To turn it back on, use
  `gh workflow enable watch -R c9r/githost`.

To remove it for good, delete `.github/workflows/watch.yml` from `main`.

## The drill

Run the watch by hand with `drill` set:

```sh
gh workflow run watch -R c9r/githost -f drill=true
```

The drill checks a URL that fails, `<WATCH_HOST>/watch-drill` by default, or `-f base=<url>`. Everything
an outage does then happens under the label `outage-drill` and with `[drill]` in the titles: the issue
on GitHub, the issue on the instance, and the webhook's `down`, with `drill: true`. Then it checks the
real instance and closes what it opened. A drill never fails the run. `-f mentions=<logins>` changes who
the drill's issue on the instance mentions.

## Your own instance

Mirror your instance's repository to GitHub (Settings › Mirror), or copy the two files into any
GitHub repository. Then set the variables `WATCH_HOST` to your instance and `WATCH_REPO` to a public
repository on it, which the `repo` and `git` checks read.
