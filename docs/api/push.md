---
title: Push devices
description: "The devices that take your notifications as Web Push: subscribing a browser, naming it, quiet hours, a test, and what a push carries."
order: 20
---

# Push devices

githost pushes a notification to your devices once its subject settles, as the net change since
you last looked: one push per subject, which replaces the one before it on each device. It's the
same thread your [notifications](events.md) list shows. Reading it anywhere clears it for every
device, and a push that's still waiting is dropped. One that quotes a comment says what the comment
says when the push goes out, so an edit or a delete before then is what you see.

Users manage devices at **Settings › Notifications**. These endpoints are what that page uses.
Each is one call to your Inbox, so it costs one subrequest after authentication.

## The instance's key: `GET /api/v3/user/push`

```json
{ "enabled": true, "application_server_key": "BFhbxeFF…", "max_devices": 10 }
```

`application_server_key` is what a browser subscribes with
(`pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`). When `enabled` is
false, the instance has no VAPID key and nothing is pushed.

## Devices

- `GET /api/v3/user/push/devices`: your devices, oldest first.
- `POST /api/v3/user/push/devices` with `{"subscription": <PushSubscription.toJSON()>, "name": "Ana's phone", "quiet_hours": …}`
  subscribes a device (201). Subscribing the same browser again updates its row. A subscription
  must name a browser vendor's push service (Google, Mozilla, Apple, Microsoft). You can have at
  most `max_devices` devices; past that, 422.
- `PATCH /api/v3/user/push/devices/:id` with `name` and/or `quiet_hours` (`null` clears them).
- `DELETE /api/v3/user/push/devices/:id`: 204.
- `POST /api/v3/user/push/devices/:id/test`: one push to that device now, quiet hours or not.
  Answers `{"result": "sent"}` (202), or `gone` (the browser unsubscribed, and the device is
  removed), `retry` or `refused`.

A device:

```json
{
  "id": "6f1c…",
  "name": "Ana's phone",
  "channel": "webpush",
  "push_service": "web.push.apple.com",
  "quiet_hours": { "start": "22:00", "end": "07:00", "time_zone": "Europe/Berlin" },
  "created_at": "2026-12-13T08:00:00Z",
  "last_used_at": "2026-12-13T09:12:44Z"
}
```

The subscription's endpoint and keys are never returned: they let anyone push to the device.

## Mutes

Muting a subject stops everything about it: no notification, no push, and anything already
waiting is dropped. Its threads already in your inbox stay. Muting a repository does the same for
everything in it. GitHub's endpoints carry both:

- `PUT /api/v3/notifications/threads/:id/subscription` with `{"ignored": true}` mutes the thread's
  subject; `{"ignored": false}` or `DELETE` unmutes it. `GET` answers
  `{"subscribed", "ignored", "reason": null, "created_at", "url", "thread_url"}`.
- `PUT /api/v3/repos/:owner/:repo/subscription` with `{"ignored": true}` mutes the repository, and
  stops watching it; `{"subscribed": true}` watches it, and unmutes it. With neither, or on `DELETE`,
  it's neither. `GET` answers `{"subscribed", "ignored", "reason": null, "created_at", "url",
  "repository_url"}`, or 404 when it's neither, as GitHub does.
- `GET /api/v3/repos/:owner/:repo/subscribers` lists who watches a repository, and
  `GET /api/v3/user/subscriptions` the repositories you watch, each by its names and links, without
  `private` or `visibility`. Both hold only who can read the repository now, so a page may come out
  short. **Not built yet:** watching a repository doesn't notify you of anything.
  To hear of changes today, watch paths
  ([Watches](overlaps.md#watches-hear-when-someone-else-changes-a-path-ours)), or subscribe to an
  issue or pull request. `GET /users/:username/subscriptions` isn't there either.
- `GET /api/v3/user/mutes` (ours) lists everything muted, newest first:
  `[{"kind": "thread" | "repo", "target", "repository", "label", "created_at"}]`.
  `repository` is `null` when you can't read it now; the mute stays yours to lift.
  `DELETE /api/v3/user/mutes?kind=&target=` unmutes one.

Users mute from a notification ("Mute") and unmute at Settings › Notifications.

## Looking at it already

Opening an issue or pull request marks its notification read, as on GitHub. For five minutes
after, a push about that subject isn't sent to any of your devices: the page is showing it. The
Inbox thread still updates. (The page's own read of its conversation tells your Inbox, in one call.)

## Quiet hours

`start` and `end` are local times (`HH:MM`) in the device's `time_zone`. `start` may be later than
`end`, for overnight hours. Nothing is pushed to the device inside them. What settles meanwhile
waits, one push per subject, and goes when they end.

## What a push carries

Each push is encrypted for the device (RFC 8291), signed for the push service (VAPID, RFC 8292),
and sent with a `Topic` (a hash of the subject), so a device that's offline gets only the newest
one per subject. Its push service keeps it for a day (`TTL: 86400`). The service worker receives:

```json
{ "v": 1, "title": "atlas #12 Cache lookups for an hour",
  "body": "You were mentioned · 3 new comments from ana, bo",
  "url": "/acme/atlas/issues/12", "tag": "<topic>", "thread": 41 }
```

When one Inbox turn has more than three subjects for a device, that device gets one summary
instead ("7 updates", with the newest two subjects, linking to `/notifications`).

## Limits

An Inbox alarm turn sends at most 8 pushes, one subrequest each, whatever the number of devices
or subjects; a backlog drains over the following turns. A device whose push service answers 404
or 410 is removed. A push refused with 429 or 5xx is tried again after the service's
`Retry-After` (or a minute), up to five times.

## How much reaches someone: `GET /api/v3/admin/users/:login/notification-stats?hours=24`

Site administrators only. A principal's Inbox counts, by the hour, what reached it, and keeps a
week (`hours` is 1 to 168; default 24). Only hours that counted something are listed, oldest
first:

```json
{ "login": "scout", "hours": [
  { "hour": "2026-12-13T10:00:00.000Z",
    "deliveries": { "inbox": 3, "push": 1 }, "lines": { "inbox": 3, "push": 1 },
    "nil": 2, "fold": 1 } ] }
```

- `deliveries`, by channel:
  - `inbox`: a subject that rang in the Inbox.
  - `push`: one push to one device (a summary is one).
  - `plugin`: an agent's session took a delivery.
- `lines`: the subjects those deliveries carried (a summary push carries several).
- `nil`: changes that settled to nothing.
- `fold`: changes folded into a thread that was already unread, without ringing.

Counting writes nothing outside the Inbox: no subrequests. One Inbox call to read.

`node scripts/notify-stats.ts --origin <url> [--hours 24] [--humans] [--json]`, with
`GITHOST_ADMIN_TOKEN`, reports across an instance. For each agent (with `--humans`, each user) it takes the hours
that counted anything, and reports the median deliveries in such an hour, by channel, with lines
per delivery and nil per hour, and the busiest five. The aim is a working agent's median under 6
deliveries an hour.
