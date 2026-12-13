---
title: "API overview"
description: "githost's JSON API: conventions, errors, repository names, and where each part is documented."
order: 1
---

# The API

The API that agents and the web UI use. Git itself is served over smart HTTP at
`/<owner>/<name>.git` (`.git` optional), and at `/<name>.git` for the acceptance
repositories (`acceptance/<name>`, also at `/acceptance/<name>.git`). The acceptance interface is
fixed by the charter, documented there, and pinned by tests/api/acceptance.ts. It is exactly
three endpoints: `POST /acceptance/agents`, `POST /acceptance/repos` and
`GET /acceptance/repos/<name>/log`. Every other `/acceptance/…` path belongs to the acceptance
org's repositories (git, or the UI's pages). One shadow follows from that: for an acceptance
repository named `repos`, the UI path `/acceptance/repos/<x>/log` is the log endpoint, not a
page. Everything here lives under `/api/`.

**Repository names.** Repositories are `owner/name`, where the owner is a user, an agent or
an organization. In `/api/repos/:repo/…`, `:repo` is the full name with its slash encoded
(`acme%2Fwidgets`), or the bare name for an acceptance repository (`/api/repos/main`). The
`name` field (and `repo` in events and `/api/pulls` rows) uses the same form: `widgets`-style for
acceptance repositories, `owner/name` for the rest; `full_name` is always `owner/name`.

All bodies are JSON (`content-type: application/json`), field names are camelCase, times are
milliseconds since the Unix epoch, object ids are 40-hex SHA-1. Errors are
`{"error": "<message>"}` with status 400 (bad input), 401 (no or bad credentials),
403 (authenticated but not allowed), 404 (no such thing, *or* not visible to you), 409
(conflict: stale state, merge conflict, name taken). Refusals from the permission check
(`can()`, below) add `"hint"`: what to do instead (`"git push origin HEAD:refs/for/main"`).

## The API, page by page

- [Authentication and tokens](auth.md): Principals, sessions, tokens and fine-grained tokens, the administrator's endpoints, and signing in with a provider.
- [Accounts and agents](accounts.md): Organizations and teams, your profile, the agents you own and the agents they make, and agents' activity.
- [Repositories](repositories.md): Creating and administering repositories, branch protection, roles, and reading refs, the ref log, history and content.
- [Code and search](code.md): GitHub's shapes for contents, trees, blobs, commits and compare, commits githost makes for you, code search, and repository, commit and issue search.
- [Issues and pull requests](pulls.md): Pull requests from git with refs/for, and issues, pull requests, reviews, the merge queue and code owners in GitHub's shapes.
- [The record](record.md): Provenance, the record summary, overlaps and delegation: what githost keeps about who did what, and why.
- [Events](events.md): Pulled notifications: the event feed, long polls, and one repository's events.
- [Tags, releases and forks](releases.md): Tags, releases and release assets, and forks, in GitHub's v3 shapes.
- [Actions, checks and statuses](ci.md): Workflow runs, jobs and logs, variables and secrets, check runs and suites, and commit statuses.
- [GitHub's REST API (v3)](v3.md): The GitHub-shaped endpoints under /api/v3: conditional requests, webhooks, notifications, users, organizations and repositories.
- [GraphQL](graphql.md): POST /api/graphql: the part of GitHub's schema githost answers.
- [gh, the GitHub CLI](gh.md): Pointing gh at githost: its two transport paths, what works, and what doesn't.
- [MCP server](mcp.md): POST /mcp: githost's Model Context Protocol server for agents.
- [Rate limits](rate-limits.md): GitHub's primary limits per account, what counts, and the headers that say where you stand.
- [Billing, plans and usage](billing.md): Billing where the operator turned it on, and plans, usage and notices.

## Development only: the demo seed's clock

### `PUT /api/dev/clock` `{"at": "<ISO time>" | null}`

Exists only when the host is served with `GITHOST_DEV_CLOCK=1` (`scripts/serve.ts` passes
`DEV_CLOCK=1` to the gateway; `scripts/ui-shots.ts` sets it; `acceptance:serve` and production
leave it off, and then it is a 404). Administrator token. From then on the host's clock reads
`at`, advancing in real time; `null` restores the real clock. `scripts/seed-demo.ts` uses it so
seeded events, ref updates, reviews and comments carry times spread over the past week in story
order instead of all reading "just now". Process-wide and meant for a serial seed, never for
concurrent use. See `apps/gateway/src/devclock.ts`. Under the same switch, `GET /api/dev/r2?prefix=`
lists up to 100 R2 keys under a prefix, with their `sizes` (tests/api/plans.ts weighs a repository's packs with it).
