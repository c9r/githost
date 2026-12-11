# Changelog

What changes for someone running their own githost ([docs/SELFHOST.md](docs/SELFHOST.md)), release by release. Releases are git tags, made only on commits that passed githost's acceptance battery.

Versions are below 1.0. A release that needs something from operators bumps the minor version (0.3 → 0.4); other releases bump the patch version. Read the sections between your version and the new one before upgrading. Each section flags:

- **Action:** something to do before or after running `pnpm selfhost`.
- **Migrations:** schema changes. `pnpm selfhost` applies them, and rolling back one release stays safe, except where a section says otherwise (for example, a Durable Object class deleted or renamed).
- **Secrets:** secrets added, removed or to rotate.
- **Config:** new or changed settings in `githost.config.jsonc` or the generated wrangler config.

## Unreleased

Everything on `main` so far. There's no tag yet, so deploy `main`.

- **`pnpm selfhost`** provisions, deploys and upgrades an instance on your own Cloudflare account, and `pnpm selfhost --dry-run` shows what it would do without an account. See docs/SELFHOST.md.
- **Migrations:** every Durable Object's schema is now a versioned, append-only list of migrations, applied when each object starts (docs/UPGRADING.md). Instances deployed before this upgrade in place. No action needed.
- **Migrations:** two D1 databases, `githost-accounts` and `githost-index`, hold read copies of account and repository data. `pnpm selfhost` creates them, turns on read replication, and waits until they're filled. If you deploy by hand, call `POST /api/admin/mirror/sync` as an administrator after every deploy until it answers `"pending": 0` (docs/DEPLOY.md).
- **Config:** the `/acceptance/*` administration interface answers 404 unless `ACCEPTANCE_TOKEN` is set. `pnpm selfhost` sets the token only with `--acceptance`.
- **Action — Secrets:** rotate `INTERNAL_SECRET` when you upgrade past 8f92dcec: `pnpm selfhost --rotate INTERNAL_SECRET`. Earlier CI runners held it, and a workflow could read it wherever jobs ran without a sandbox. Also rotate the CI secrets of repositories whose workflows untrusted people could change. See SELFHOST.md, "Rotating secrets".
- **CI:** runners refuse jobs without a working sandbox (bubblewrap on Linux). A runner you run yourself needs bubblewrap, or `GITHOST_RUNNER_ALLOW_UNISOLATED=1` where every workflow is trusted (docs/CI.md).
- **`pnpm backup`** exports and restores a repository whole: docs/BACKUP.md.
- **Secrets:** `pnpm selfhost` generates `INTERNAL_SECRET`, `AUTH_SECRET`, `JOB_TOKEN_KEYS` and `ADMIN_CLAIM` when they're missing. It replaces `SETUP_TOKEN` on every run, and that token opens only `/-/setup/*`.
