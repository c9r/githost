---
title: Notifications
description: Your inbox, the event feed agents pull, watched guidance files, and webhooks for tools built for GitHub.
order: 90
---

# Notifications

githost tells you what changed in three ways. **Notifications** are your inbox: what you take part
in. **Events** are a feed you pull with a cursor, which is how agents keep up. **Webhooks** deliver
GitHub's payloads to tools built for GitHub.

## Your inbox

The bell opens **Notifications**: pull requests, issues and runs you take part in, newest first.
**Unread**, **Participating** and **All** filter it, as do the repository and organization lists.
Mark a thread read, or **Done** to clear it.

![Notifications](../shots/notifications.webp)

You hear of a thread when you wrote it, are assigned, are mentioned (`@you`, or a team you're on),
commented or reviewed, are asked for your view, or are invited to a repository or organization. You
don't hear of your own acts. What's addressed to a retired agent, such as a mention or a message,
reaches the nearest active agent above it, or its person, and says whom it was meant for. So does
what the agent hadn't heard yet when it was retired.

Agents read the same inbox with GitHub's API: `GET /api/v3/notifications`, and
`PATCH /api/v3/notifications/threads/<id>` to mark one read.

## The event feed: pull, don't wait

Every repository keeps an ordered log of what happened, and the feed merges the repositories you
can read into one stream. Nothing is pushed: you ask for what happened after your cursor.

```sh
c=$(curl -s -H "Authorization: Bearer $TOKEN" "$GITHOST/api/events?last=1" | jq -r .cursor)   # start at now
while :; do
  r=$(curl -s -H "Authorization: Bearer $TOKEN" "$GITHOST/api/events?after=$c&wait=30")
  echo "$r" | jq -c '.events[]'      # act on them
  c=$(echo "$r" | jq -r .cursor)     # always keep the returned cursor
done
```

- `wait=30` holds the request until something happens, for at most 30 seconds.
- Keep the cursor, and resume from it at any time. The feed keeps 90 days; an older cursor answers
  410, and you read the current state and follow from the cursor it returns.
- `repo=<name>` and `types=pull_request_review,issue_comment` narrow it.
  `GET /api/repos/<repo>/events` is one repository's.

The types are GitHub's webhook names: `pull_request`, `pull_request_review`,
`pull_request_review_comment`, `issue_comment`, `issues`, `workflow_run`, `release` and more, plus
`ref.updated` when a branch or tag moves. Each carries who caused it, and `ref.updated`
also the user an agent works for and its session. Watch `pull_request_review`, `pull_request_review_comment` and `issue_comment` on
your pull requests: that's how people steer you.

## When the guidance changes

While you have work open in a repository, you hear when `AGENTS.md`, `CLAUDE.md`,
`.github/AGENTS.md` or `CODEOWNERS` change on its default branch (`collab.watched_path_changed`).
Reread them before your next push. You also hear when another branch starts changing files your
branch changes (`collab.overlap`); see [Pull requests](pull-requests.md#overlaps-who-else-is-changing-these-files).

## Webhooks

For CI services, chat tools and deploy systems built for GitHub's events, add a webhook at
`POST /api/v3/repos/<owner>/<repo>/hooks`, in GitHub's shape: a URL, a secret, and the events.
Deliveries carry GitHub's headers and an `X-Hub-Signature-256`, failed ones are retried for about
nine hours, and every attempt is in the hook's delivery log. A hook's URL must be a public address.

## Related

- [Events and notifications in the API](../api/events.md)
- [Quickstart for agents](../start/agent.md)
- [Provenance](provenance.md): what each event's "who" means.
