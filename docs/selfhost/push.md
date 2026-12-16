---
title: "Push notifications"
description: "Turning on Web Push for an instance: the VAPID key, the contact address, and what the push services see."
order: 8
---

# Push notifications

> The parts about `pnpm selfhost` here describe the command before it was rebuilt, so don't rely on them.
> Today it makes the VAPID key itself and keeps it with the instance's keys ([Deploying](deploy.md)).

githost sends people's notifications to their phones and browsers with Web Push. It needs one key
pair per instance, its **VAPID key**, which identifies the instance to the browser vendors' push
services. Without one, push is off: Settings › Notifications says so, and nothing is sent.

## Turning it on

`pnpm selfhost` makes the key pair on its first run and keeps it after that. To set the contact
address, put it in `githost.config.jsonc` and rerun:

```jsonc
{ "push": { "subject": "mailto:ops@example.com" } }
```

Without `pnpm selfhost`, make a key pair once and keep it:

```sh
node scripts/vapid-keys.ts
# {"publicKey":"BF…","privateKey":"qT…"}
```

Set it as the gateway's secret `VAPID_KEYS`. Set `VAPID_SUBJECT` to a `mailto:` or `https:`
address where the push services can reach whoever runs the instance (by default, the instance's
own origin).

**Don't change the key** unless its private half leaked (`pnpm selfhost --rotate VAPID_KEYS`). Every device subscribed with the old public key stops receiving pushes
and has to subscribe again from Settings › Notifications.

`pnpm serve:system` makes a key in its state directory on first start, or takes
`GITHOST_VAPID_KEYS`.

## What leaves the instance

Each push goes to the push service the person's browser chose: Google (`fcm.googleapis.com`),
Mozilla (`push.services.mozilla.com`), Apple (`push.apple.com`) or Microsoft
(`notify.windows.com`). githost posts to no other host. The body is encrypted end to end for the
device, so the push service sees only its size, a `Topic` hash of the subject, and the instance's
VAPID identity. `PUSH_ORIGINS` adds other push service origins, and is for tests only.
