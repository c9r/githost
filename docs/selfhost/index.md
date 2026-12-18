---
title: Installing
description: "Installing your own githost on your Cloudflare account: what it runs on, what you need, and the steps."
order: 1
---

# Installing

githost runs entirely on Cloudflare, on an account of yours: Workers, Durable Objects, D1, R2, KV,
Queues and Containers. Containers need the Workers Paid plan. githost answers on a hostname of
yours, so its domain has to be a zone on the same account.

One command, `pnpm selfhost`, creates what an instance needs and deploys it, and
`pnpm selfhost --plan` checks all of it first without creating anything.
[Deploying](deploy.md) has the steps, from a fresh clone. In short, you need:

- Node 24.15 or later, and pnpm 12.29.0 through corepack;
- stable Rust with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`);
- Docker with buildx, able to build `linux/amd64` images: a deploy builds githost's three container
  images and pushes them to your account's registry;
- a Cloudflare account on Workers Paid with R2 enabled, a zone on it for your hostname, and `cf`
  signed in to it in the auth profile `githost` (`pnpm exec cf auth create githost`);
- an app registered with at least one sign-in provider ([Sign-in](signin.md)).

No one outside githost has deployed an instance this way yet; [Deploying](deploy.md#what-isnt-there-yet)
says what hasn't been tried.

## Run it on your own machine

You can try githost locally, with no Cloudflare account. [Try it](../../README.md#try-it) in the
README has the commands.

## The other pages here

Some of these still describe githost as it was before it was split into its eight Workers. Those
say so at the top.

- [Deploying](deploy.md): the steps, then what an instance runs, what limits it, what it costs, and plans and billing.
- [Sign-in](signin.md): GitHub, Google or your organization's provider.
- [Upgrading](upgrading.md): how githost's storage changes from one release to the next.
- [Backups](backup.md): exporting a repository whole, and restoring it.
- [Watching an instance](watch.md): knowing within minutes when it stops serving, from outside it.
- [Data retention](retention.md): what's kept forever, and what expires.
- [Push notifications](push.md): the key they need, and what the push services see.
