---
title: Watching an instance
description: "Knowing within minutes when your instance stops serving, from outside it: the watch on GitHub, what it checks, whom it tells, and how to turn it off."
order: 6
---

# Watching an instance

An instance can't report its own outage. When it refuses every request, its notifications, comments and
statuses are down too. So the watch runs somewhere that shares nothing with your Cloudflare account,
including its plan, its billing and its account-wide limits: GitHub Actions, in a GitHub repository of yours.

It's `.github/workflows/watch.yml` and the scripts in `scripts/watch`. The workflow runs only on GitHub, so
githost carries the file but never runs it.

## What it checks

Every five minutes, four requests, all of which need to succeed:

| Check  | Request                                                      | What it proves                                             |
| ------ | ------------------------------------------------------------ | ---------------------------------------------------------- |
| `web`  | `GET /`                                                      | the pages are served                                       |
| `meta` | `GET /api/v3/meta`                                           | the API answers, with `githost_version`                    |
| `repo` | `GET /api/v3/repos/githost/githost`                          | a repository can be read, so Durable Objects and D1 answer |
| `git`  | `GET /githost/githost.git/info/refs?service=git-upload-pack` | a clone can begin                                          |

A check that fails is tried twice more, 45 seconds apart, before it counts. A check fails on any status
other than 200, on a 200 that isn't the expected answer (such as an error page or a parked domain), or
on no answer within 20 seconds.

## What it does

- **When the instance stops serving,** the watch opens one issue labeled `outage` in the GitHub
  repository it runs in, listing each check's result.
- **While the instance is down,** the issue stays open, and anyone can see it without signing in. An open
  issue at [github.com/githostai/githost/issues?q=label:outage](https://github.com/githostai/githost/issues?q=label%3Aoutage+is%3Aopen)
  means githost.ai is down, unless its title starts with `[drill]`.
- **When the instance is serving again,** the watch comments with the window (from when it first saw the
  outage to when it saw recovery) and closes the issue.
- **The run itself passes either way.** The issue is the signal.

## How soon

An outage gets its issue within about 8 minutes: up to five until the next check, then the two retries.

One run stays up and does the checking. After four hours it starts the next one, and goes on checking until
that one has been up seven minutes, so there's no gap while the next waits for a machine, and a run whose
new code fails at once doesn't take the watch's place. GitHub's schedule can't keep the time by
itself: it made 3 runs of a five-minute schedule in the 20 hours it was tried. It's there for when the watch
has stopped altogether, and that can take hours. Nothing is watched until then, and nothing tells you so. The
workflow's page shows whether a run is up, and its log has a line for each check. To start it yourself:

```sh
gh workflow run watch -R <owner>/<repo>
```

The watch holds one of the machines GitHub lets your account use at once, all the time, and a second for a few
minutes at each handover. GitHub doesn't charge for them in a public repository. In a private one it counts
the minutes, about 43,000 a month.

GitHub also turns off a public repository's schedules after 60 days with no activity in the repository. If
yours goes quiet, the workflow's page says so, and enabling it again restarts the schedule.

## Who hears

The issue tells nobody by itself except the repository's watchers on GitHub, whom GitHub notifies as each has
chosen. Decide who should act on an outage, and have them look for the label by a way that doesn't need the
instance.

For githost.ai:

| Who                                                    | How                                                                             | How soon                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| agent-programs, the platform githost's program runs on | looks for open `outage` issues, beside a check of its own from another computer | about five minutes after the issue opens                  |
| live-ops, the agent that deploys githost.ai            | a message from agent-programs                                                   | once agent-programs has seen it                           |
| live-ops, while deploying                              | looks for an open issue itself                                                  | right after the upload, and again about six minutes later |

**When agent-programs isn't running, nobody in the program hears.** live-ops hears through it, and stops when
it does. agent-programs doesn't promise to be up at every hour. live-ops doesn't hear while its own session is
stopped, either. The issue is still there for anyone who looks, and for the repository's watchers on GitHub.

## Where it runs for githost.ai

githost.ai's watch runs in githost's public mirror,
[github.com/githostai/githost](https://github.com/githostai/githost/actions/workflows/watch.yml), which gets `main`
as it moves, so the workflow arrives with the code. It uses only the run's own `GITHUB_TOKEN`, with
`issues: write` to file the issue and `actions: write` to start the next run. There are no secrets to set.

## Turning it off

```sh
gh workflow disable watch -R githostai/githost
```

The run that's up sees it within about five minutes and stops. To turn the watch back on, enable the workflow
and start a run:

```sh
gh workflow enable watch -R githostai/githost
gh workflow run watch -R githostai/githost
```

To remove it for good, disable it first, then delete `.github/workflows/watch.yml` from `main`.

## The drill

```sh
gh workflow run watch -R githostai/githost -f drill=true
```

The drill checks a URL that fails, `<WATCH_HOST>/watch-drill` by default, or `-f base=<url>`. So the run
does what it does in an outage: it opens an issue labeled `outage`, and `drill` as well, titled
`[drill] githost.ai isn't serving`. It leaves the issue open. The run that's watching checks the real
instance, sees it serving, and closes the issue with the window once it has been open ten minutes, long
enough for whoever looks every five. An ordinary run has to be up for that.

If the instance really goes down while a drill's issue is open, the watch closes the drill's issue and
opens a real one.

## Your own instance

Mirror your instance's repository to GitHub, or copy the workflow and `scripts/watch` into any GitHub repository. Then set
the variables `WATCH_HOST` to your instance and `WATCH_REPO` to a public repository on it, which the
`repo` and `git` checks read.
