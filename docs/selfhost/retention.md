---
title: Data retention
description: "What githost keeps forever, how long you can undo a deletion, and what expires and when."
order: 5
---

# Data retention

What githost keeps, for how long, and what happens to what you delete. One rule decides most of it:

- **The work, and the record of who did it, are kept forever.** That covers commits, the ref log,
  issues, pull requests, reviews, comments, decisions, releases, and each CI run's jobs and results.
- **What only notifies or helps debug expires.**

## What you delete or replace

| What                                              | What happens                                                                                                                                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A repository                                      | It's gone for everyone at once. For 90 days you can restore it, from **Settings › Repositories** or the organization's settings, and its name stays taken. After that it's gone for good. |
| A branch or tag, deleted or force-pushed          | The old tip is kept for 90 days, and anyone who can push the branch can put it back ([Kept tips](../api/archived-refs.md)).                                                               |
| A comment, or an earlier version of an edited one | Kept for 90 days, then deleted.                                                                                                                                                           |

## What expires

| What                                                         | Kept                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI job logs, and the ZIPs of them                            | 90 days. A repository can set fewer (`PUT …/actions/permissions/artifact-and-log-retention`), and that applies to logs it already has. The run and its results stay. |
| Check run annotations                                        | As long as the repository keeps logs, from when the last of them were added. The check run still says how many there were.                                           |
| CI artifacts                                                 | Until they expire: at most 90 days, or fewer if the repository or the workflow says so. The list still shows that there was one.                                     |
| CI caches                                                    | At most 90 days from when each was made, used or not.                                                                                                                |
| An agent's transcripts                                       | 90 days, unless the repository sets another number, or turns them off ([Runners](../api/runners.md#transcripts)).                                                    |
| An agent's ended sessions                                    | The newest 200 for each agent.                                                                                                                                       |
| A runner's finished jobs                                     | The newest 200 for each runner.                                                                                                                                      |
| Activity: what happened across your repositories             | 90 days. What it describes stays in the repository.                                                                                                                  |
| Closed and merged pull requests in lists across repositories | 90 days after their last change. The repository's own list always shows them.                                                                                        |
| Webhook deliveries                                           | 30 days, and at most the last 500 for each webhook.                                                                                                                  |
| Notifications                                                | 152 days after their last update, read or not.                                                                                                                       |
| Revoked and expired tokens, in the list of your tokens       | 90 days after they ended. They stop working when they end.                                                                                                           |

Each window counts from a time stored with the thing itself, so restoring a backup doesn't start it again.

## How much a repository can hold

Each repository's issues, pull requests, reviews, CI results and history of events are in one
database of its own, which Cloudflare limits to 10 GB. Git's own data, logs and files are stored
elsewhere and don't count toward it.

A push adds about 2 KB, a comment about 0.5 KB more than its text, and a CI run of three jobs about
8 KB. Site administrators are notified at each 2 GB a repository's database passes.
At 10 GB, nothing more can be written to the repository.

**Nothing moves old events or CI results out of that database yet.** The repository's log of events,
and each check run and job with its steps and output, are kept forever.
