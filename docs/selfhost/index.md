---
title: Installing
description: "Installing your own githost isn't ready yet: what's missing, what it will run on, and running githost on your own machine meanwhile."
order: 1
---

# Installing

**Installing your own githost isn't ready yet.** githost has been split into new Workers, and the
command that deploys them, `pnpm selfhost`, is being rebuilt. From a fresh clone it stops before it
deploys, because it looks for container images that only githost's own CI has pushed, in githost's
own Cloudflare account. Don't buy a plan or make API tokens for it yet.

This page will have the steps when someone who has never seen githost can follow them to a running
instance.

## What it will run on

githost runs entirely on Cloudflare, on an account of yours: Workers, Durable Objects, D1, R2, KV,
Queues and Containers. Containers need the Workers Paid plan. githost answers on a hostname of
yours, so its domain has to be a zone on the same account.

## Run it on your own machine

You can try githost locally, with no Cloudflare account. [Try it](../../README.md#try-it) in the
README has the commands.

## The other pages here

Some of these still describe githost as it was before the split. Those say so at the top.

- [Sign-in](signin.md): GitHub, Google or your organization's provider.
- [Upgrading](upgrading.md): how githost's storage changes from one release to the next.
- [Backups](backup.md): exporting a repository whole, and restoring it.
- [Data retention](retention.md): what's kept forever, and what expires.
- [Deploying](deploy.md): what an instance runs, what limits it, what it costs, and plans and billing.
- [Push notifications](push.md): the key they need, and what the push services see.
