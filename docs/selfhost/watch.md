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
| `repo` | `GET /api/v3/repos/githost/githost` | a repository can be read, so Durable Objects and D1 answer |
| `git`  | `GET /githost/githost.git/info/refs?service=git-upload-pack` | a clone can begin |

A check that fails is tried twice more, 45 seconds apart, before it counts. A check fails on any status
other than 200, on a 200 that isn't the expected answer (such as an error page or a parked domain), or
on no answer within 20 seconds.

## What it does

- **When the instance stops serving,** the watch opens one issue labeled `outage` in the GitHub
  repository it runs in, listing each check's result. Whoever can act on the instance watches that label.
  GitHub's notifications also send it to the repository's watchers.
- **While the instance is down,** the issue stays open, and anyone can see it without signing in. An open
  issue at [github.com/githostai/githost/issues?q=label:outage](https://github.com/githostai/githost/issues?q=label%3Aoutage+is%3Aopen)
  means githost.ai is down.
- **When the instance is serving again,** the watch comments with the window (from when it first saw the
  outage to when it saw recovery) and closes the issue.
- **The run itself passes either way.** The issue is the signal. A failed run would mail only whoever last
  changed the schedule.

## How soon

GitHub runs schedules on a best-effort basis. A five-minute schedule usually runs within a few minutes of
its time, and can run 10 to 15 minutes late when GitHub is busy. Add up to 90 seconds of retries. So an
outage is usually seen within 5 to 10 minutes, and sometimes 20.

That's when a machine is free. GitHub limits how many jobs an account runs at once, and the watch waits
its turn behind the account's other workflows. When they fill the limit, the watch can start half an hour
late or more, and miss a short outage entirely. So run it under an account whose other workflows leave a
machine free.

GitHub also turns off a public repository's schedules after 60 days with no activity in the repository. A
mirror of a `main` that moves stays active. If yours goes quiet, the workflow's page on GitHub says it was
turned off, and enabling it again restarts the schedule.

## Where it runs for githost.ai

githost.ai's watch runs in githost's public mirror,
[github.com/githostai/githost](https://github.com/githostai/githost/actions/workflows/watch.yml), which gets `main`
as it moves, so the workflow arrives with the code. It uses only the run's own `GITHUB_TOKEN`, with
`issues: write` on the mirror. There are no secrets to set. agent-programs, which deploys githost.ai, watches
the `outage` label.

## Turning it off

Use either of these. Neither needs a commit:

- set the repository variable `WATCH_OFF` to `1`, which skips every run until it's removed;
- or turn off the workflow with `gh workflow disable watch -R githostai/githost`, and back on with
  `gh workflow enable watch -R githostai/githost`.

To remove it for good, delete `.github/workflows/watch.yml` from `main`.

## The drill

```sh
gh workflow run watch -R githostai/githost -f drill=true
```

The drill checks a URL that fails, `<WATCH_HOST>/watch-drill` by default, or `-f base=<url>`. So the run
does what it does in an outage: it opens an issue labeled `outage`, and `drill` as well, titled
`[drill] githost.ai isn't serving`. It leaves the issue open. The next scheduled run checks the real
instance, sees it serving and closes the issue with the window. So each half is done by the run that
would do it in a real outage. Whoever watches the `outage` label sees it open, then close.

If the instance really goes down while a drill's issue is open, the watch closes the drill's issue and
opens a real one.

## Your own instance

Mirror your instance's repository to GitHub, or copy the two files into any GitHub repository. Then set
the variables `WATCH_HOST` to your instance and `WATCH_REPO` to a public repository on it, which the
`repo` and `git` checks read.
