---
title: "Push notifications"
description: "Web Push on an instance: the VAPID key pair pnpm selfhost makes, which Workers use it, and what the push services see."
order: 8
---

# Push notifications

githost sends people's notifications to their phones and browsers with Web Push. It needs one key
pair per instance, its **VAPID key**, which identifies the instance to the browser vendors' push
services. Without one, push is off: Settings › Notifications says so, and nothing is sent.

## How an instance uses the key

Three of the eight Workers take part:

- **`repo`** holds the whole pair, as the secret `VAPID_KEYS`. Each person's Inbox lives in `repo`,
  keeps their devices' subscriptions, and sends the pushes: it encrypts each one for the device and
  signs it with the private key.
- **`api`** and **`web`** have only the public half, as the var `VAPID_PUBLIC_KEY`. `api` answers
  `GET /api/v3/user/push` with it, and the Settings page hands it to the browser to subscribe with.
  When it's empty, both say push is off.

`repo` also names a contact in every push, `VAPID_SUBJECT`: a `mailto:` or `https:` address where
the push services can reach whoever runs the instance. Empty, it's the instance's own origin.

## Turning it on

`pnpm selfhost` turns push on for every instance. Its first deploy makes the key pair with the
instance's other keys and keeps it in the secrets folder (in the key set in
`githost-system.<env>.env`, [Deploying](deploy.md)). Every later deploy reuses it, gives `repo` the
pair and `api` and `web` the public half, and sets `VAPID_SUBJECT` to `https://<host>`.

What isn't there yet:

- **Your own contact address.** `pnpm selfhost` always sets `VAPID_SUBJECT` to the instance's
  origin. The `push.subject` setting in `githost.config.jsonc` was the old command's, and isn't read
  now. Neither is a `VAPID_SUBJECT` under `vars`.
- **Replacing the key.** `--rotate-key` takes signing keys only, and there's no command that makes a
  new VAPID pair. Don't change it unless its private half leaked: every device subscribed with the
  old public key stops receiving pushes and has to subscribe again from Settings › Notifications.

Without `pnpm selfhost`, make a key pair once and keep it:

```sh
node scripts/vapid-keys.ts
# {"publicKey":"BF…","privateKey":"qT…"}
```

Set the whole JSON as `repo`'s secret `VAPID_KEYS`, and its `publicKey` as `VAPID_PUBLIC_KEY` on
`api` and `web`. The three must agree: a browser subscribed with one public key can't receive
pushes signed with another pair's private key.

**Don't change the key** unless its private half leaked (`pnpm selfhost --rotate VAPID_KEYS`). Every device subscribed with the old public key stops receiving pushes
and has to subscribe again from Settings › Notifications.

`pnpm serve:system` makes a pair with its other keys in its state directory on first start, or takes
`GITHOST_VAPID_KEYS`, and gives it to the three Workers the same way.

## What leaves the instance

Each push goes from `repo` to the push service the person's browser chose: Google
(`fcm.googleapis.com`), Mozilla (`push.services.mozilla.com`), Apple (`push.apple.com`) or
Microsoft (`notify.windows.com`). `repo` posts to no other host. The body is encrypted end to end
for the device, so the push service sees only its size, a `Topic` hash of the subject, and the
instance's VAPID identity. `repo`'s var `PUSH_ORIGINS` adds other push service origins, and is for
tests only.
