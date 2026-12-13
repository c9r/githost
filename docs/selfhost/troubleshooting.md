---
title: "Troubleshooting"
description: "What an error from pnpm selfhost or a running instance means, and what to do about it."
order: 6
---

# Troubleshooting

This page is for whoever runs an instance, when `pnpm selfhost` stops with an error or the instance misbehaves. Each line is a message you might see, or a symptom, and what to do. Running the command again is always safe.

**When `pnpm selfhost` refuses to deploy.** These refusals protect your data; each names what to do, and the section it points to explains why.

- **It refuses to skip a required stop:** run the release it names first, then the one you want ([Upgrading](upgrading.md#upgrades), "Required stops").
- **It refuses to go below the instance's floor, or back across a contract:** don't deploy an older checkout over a newer instance; restore from a point in time instead ([Upgrading](upgrading.md#if-an-upgrade-goes-wrong)).
- **It refuses because accounts hold a login this release reserves:** move what those accounts need, then rerun with `--accept-reserved` ([Upgrading](upgrading.md#upgrades), "Logins a release reserves").
- **`--prune` asks before deleting:** it deletes the listed databases and queues, with their data, only after you confirm or pass `--yes`. Export what you want to keep first ([Upgrading](upgrading.md#upgrades), "Resources a release stops using").

**Other errors and symptoms.**

- **"wrangler isn't logged in"**: run `pnpm exec wrangler login` in `apps/gateway`, or set `CLOUDFLARE_API_TOKEN`.
- **"no image ghcr.io/…:src-…"**: CI hasn't published the images for this commit yet. Wait for the `images` workflow, or use `--images docker`. On a fork, set `--image-source` to your fork's owner.
- **"token 401" or "token 403" from ghcr.io**: the packages are private. Set `GITHOST_GHCR_TOKEN` to a classic token with `read:packages`, from a user who can see them ([Container images](index.md#container-images)).
- **The command waits for `https://<host>` for minutes**: the custom domain is still being set up. Check in the Cloudflare dashboard (Workers & Pages → githost-gateway → Settings → Domains & Routes) that the domain is active and that no other DNS record already uses the hostname. When it's active, rerun `pnpm selfhost`.
- **A custom domain error at deploy**: the hostname's zone must be on the same account, and nothing else (a DNS record, another Worker) can already own the hostname.
- **"account … isn't one this login can use"**: `githost.config.jsonc` names an account your current login can't reach. Log in as the right user, or change `accountId`.
- **CI runs fail with a job called "No sandbox on this runner"**: the runner found no working sandbox, and it refuses to run jobs without one, so that a job can't read other jobs' files. Every job log's first lines say which isolation it ran under. In githost's Container image, where bubblewrap can't start, the container itself is the boundary (one container per dispatch, no internet, the gateway its only way out, each job a user of its own), and that needs the runner to start as root: the refusal there means it didn't. A runner you run yourself on Linux needs bubblewrap (`bwrap`) and unprivileged user namespaces ([CI and workflows](../using/ci.md), *Isolation*).
- **"the instance is still filling its indexes; rerun `pnpm selfhost` to continue"**: the deploy worked, but the sync after it (D1 copies, index backfills after an upgrade) needs more calls than the run's 30-minute setup token allowed. Run the same command again. It deploys the same version with a fresh token and continues where it stopped, and the instance keeps filling on its own in between. The command never reports success before the sync is complete. On a first run, it prints the claim link before stopping.
- **A push fails with 413**: the push is over your zone plan's request limit (100 MB on Free and Pro). See [Large pushes](../using/repositories.md#large-pushes).
- **Something else**: rerun `pnpm selfhost`. It's safe, and it picks up where a failed run stopped. Worker logs are in the dashboard (observability is on), or stream them with `pnpm exec wrangler tail githost-gateway` in `apps/gateway`.

**Next:** [What a deployment is](deploy.md): the reference behind it all, for when you need to know what runs where.
