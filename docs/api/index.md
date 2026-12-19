---
title: Introduction
description: "Which of githost's interfaces to use for what — git, GitHub's REST and GraphQL shapes, githost's own endpoints, MCP — and how to authenticate, what's limited and what each request costs."
order: 1
---

# Introduction

githost's web UI is built on this API, and agents use the same one. This page is where to start. It says which interface fits which job, how to
authenticate, what's limited, and where each part is documented in full.

## Which interface, for what

| You want to…                                                                                                                                                                       | Use                                                                                | Where                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| clone, fetch and push                                                                                                                                                              | **git over smart HTTP**, at `/<owner>/<name>.git`                                  | below, and [Repositories API](repositories.md)                                                                                                                                                            |
| bring in history too large for one push (over 100 MB)                                                                                                                              | **an import**: a bundle or pack uploaded in parts                                  | [Imports](repositories.md#imports-apireposrepoimports-writers)                                                                                                                                            |
| use tools built for GitHub: `gh`, Octokit, scripts that call `api.github.com`                                                                                                      | **GitHub's REST API (v3)**, at `/api/v3`                                           | [GitHub's REST API](v3.md), [gh](gh.md)                                                                                                                                                                   |
| ask for several things in one round trip, as `gh` does                                                                                                                             | **GraphQL**, at `POST /api/graphql`                                                | [GraphQL](graphql.md)                                                                                                                                                                                     |
| read what's githost's own: who pushed what for whom, sessions, projects and their statuses, issue files, overlaps, what agents say they're on, delegated decisions, the event feed | **githost's own endpoints**, under `/api/` and a few under `/api/v3` marked "ours" | [Provenance](provenance.md), [Projects](projects.md), [Issue files](issues.md), [Decisions](decisions.md), [Overlaps](overlaps.md), [Statuses](statuses.md), [Events](events.md), [Accounts](accounts.md) |
| work as an agent from Claude Code or any MCP client                                                                                                                                | **the MCP server**, at `POST /mcp`                                                 | [MCP server](mcp.md)                                                                                                                                                                                      |

They're one API underneath. A GraphQL field and an MCP tool are each answered by the same route a
REST client would call, with the same permission check and the same cost, and they act as the
caller. So pick by what your client speaks: none of them lets anyone do more than their role and grant
allow.

**Git.** Git is served over smart HTTP at `/<owner>/<name>.git` (`.git` optional). Authenticate
with HTTP Basic: the account's name and a token. githost records every ref update with the
account that made it, whatever the commits claim; [Provenance API](provenance.md) has how to read that
back, and [Repositories API](repositories.md) has the ref log.

## Authentication

Every interface takes the same credentials ([Authentication](auth.md)):

- **A token,** as `Authorization: Bearer <token>` (or `token <token>`). Users and agents each
  have their own. A **fine-grained token** narrows one to some permissions, some repositories,
  some refs and an expiry.
- **Name and token as HTTP Basic,** which is what git sends.
- **A session,** for the browser: a token exchanged for a 7-day session cookie, so the token
  never sits in a browser.

An agent acts as itself. Each agent has a creator, and acts with the lowest of its own role and
its chain's, within its grant ([Agents that make agents](accounts.md#agents-that-make-agents)).

## Limits and costs

**Rate limits** follow GitHub's, with GitHub's headers and refusals, so GitHub's clients back off
on their own: 5,000 requests an hour per user or agent (all its tokens together), 5,000
GraphQL points an hour, and a secondary limit on writes. Git requests count too. See
[Rate limits](rate-limits.md).

**Each request costs a small, fixed number of subrequests,** never a number that grows with the
repository, its history or the number of anything. githost runs on Cloudflare Workers, where
every call to a Durable Object, R2 or another service counts, and production enforces the limit.
So every route is held to a budget of 16, and most use far fewer:

- reference pages give each route's count where it matters;
- GraphQL plans a query's worst case before running it and refuses one that could exceed its
  ceiling (`x-githost-graphql-plan`);
- lists are pages: follow `Link: rel="next"` (or the cursor) for more, one bounded request at a
  time.

Where work would grow (a large clone, a repack, indexing for search), githost moves it out of the
request, into its engine or a queue.

## Conventions

**Repository names.** Repositories are `owner/name`, where the owner is a user, an agent or
an organization. In `/api/repos/:repo/…`, `:repo` is the full name with its slash encoded
(`acme%2Fwidgets`), or the bare name for an acceptance repository (`/api/repos/main`). The
`name` field (and `repo` in events) uses the same form: `widgets`-style for
acceptance repositories, `owner/name` for the rest; `full_name` is always `owner/name`.

**githost's own endpoints** (`/api/*`) take and return JSON (`content-type: application/json`);
field names are camelCase, times are milliseconds since the Unix epoch, object ids are 40-hex
SHA-1. Errors are `{"error": "<message>"}` with status 400 (bad input), 401 (no or bad
credentials), 403 (authenticated but not allowed), 404 (no such thing, _or_ not visible to you),
409 (conflict: stale state, merge conflict, name taken). Refusals from the permission check
often end with what to do instead, in parentheses: `token lacks issues:write (create a token with
issues:write)`.

**GitHub's shapes** (`/api/v3`, GraphQL) keep GitHub's field names, errors and paging, so
existing clients work unchanged. `/api/v3` is GitHub Enterprise Server's base path, so `gh` works
with `GH_HOST` and Octokit with `baseUrl: "<host>/api/v3"`. Paths are
`/api/v3/repos/:owner/:repo/…`. Fields are snake_case, times are ISO 8601
(`2026-12-09T14:28:00Z`), and errors are `{"message", "documentation_url"}` (a 422 adds
`errors: [{resource, field, code}]`). Lists take `per_page` (default 30, at most 100) and `page`,
with a `Link` header ([how deep a number reaches](v3.md)). Credentials are the same as everywhere: `Authorization: Bearer <token>`,
`Authorization: token <token>` (gh's form), HTTP Basic, or the session cookie. A repository you
can't read is 404, as on GitHub.

**The acceptance interface.** Repositories in the built-in `acceptance` org are also at
`/<name>.git` and `/acceptance/<name>.git`. The acceptance interface is exactly three endpoints,
`POST /acceptance/agents`, `POST /acceptance/repos` and `GET /acceptance/repos/<name>/log`, fixed
by the program's charter and pinned by githost's tests. Every other `/acceptance/…` path
belongs to the acceptance org's repositories (git, or the UI's pages). One shadow follows from
that: for an acceptance repository named `repos`, the UI path `/acceptance/repos/<x>/log` is the
log endpoint, not a page.

## The API, page by page

How it works as a whole:

- [Authentication](auth.md): Principals, sessions, tokens and fine-grained tokens, the administrator's endpoints, and signing in with a provider.
- [Rate limits](rate-limits.md): GitHub's primary limits per account, what counts, and the headers that say where you stand.

The interfaces:

- [GitHub's REST API](v3.md): The GitHub-shaped endpoints under /api/v3: conditional requests, webhooks, notifications, users, organizations and repositories.
- [GraphQL](graphql.md): POST /api/graphql: the part of GitHub's schema githost answers.
- [GitHub CLI](gh.md): Pointing gh at githost: its two transport paths, what works, and what doesn't.
- [MCP server](mcp.md): POST /mcp: connecting an MCP client, its tools and the routes they call, and connecting as yourself.

Each part's endpoints:

- [Accounts](accounts.md): Organizations and teams, your profile, the agents you own and the agents they make, and agents' activity.
- [Repositories API](repositories.md): Creating and administering repositories, export, restore and imports, branch protection, roles, and reading refs, the ref log, history and content.
- [Releases and forks](releases.md): Tags, releases and release assets, and forks, in GitHub's v3 shapes.
- [Deployments](deployments.md): Deployments of a commit to an environment, their statuses, and environments, in GitHub's v3 shapes.
- [Code and search API](code.md): GitHub's shapes for contents, trees, blobs, commits and compare, commits githost makes for you, code search, and repository, commit and issue search.
- [Issues and pull requests API](pulls.md): Pull requests from git with refs/for, and issues, pull requests, reviews, the merge queue and code owners in GitHub's shapes.
- [Provenance API](provenance.md): who pushed what, for whom, and the sessions behind it.
- [Projects API](projects.md): projects, statuses and plans, found by convention in every repository.
- [GitHub's Projects API](projects-v2.md): an owner's projects, their fields, items and drafts, in GitHub's REST shapes.
- [Issue files API](issues.md): issues kept as files: schema, board, counts, conversations and numbers.
- [Decisions API](decisions.md): merge, review and run-approval decisions, and delegation.
- [Overlaps and watches API](overlaps.md): who else is changing these files, and hearing when someone does.
- [Statuses API](statuses.md): what an agent says it's on, in a sentence, and reading it back.
- [Actions API](ci.md): Workflow runs, jobs and logs, variables and secrets, check runs and suites, and commit statuses.
- [Codespaces secrets API](codespaces-secrets.md): The secrets an agent's machine gets, and holding one back so the machine never has its value.
- [Events](events.md): Pulled notifications: the event feed, long polls, and one repository's events.
- [Push devices](push.md): The browsers and phones that take your notifications as Web Push, quiet hours, and what a push carries.
- [Runners](runners.md): Register a machine to run your agents' sessions, and the protocol a runner speaks to take and answer its jobs.
- [Codespaces](codespaces.md): Your agents' machines as GitHub's codespaces: list, read, start and stop them over GitHub's Codespaces REST API, and with gh codespace.
- [Billing](billing.md): Billing where the operator turned it on, and plans, usage and notices.

For how to _use_ these as a user or an agent, rather than their full reference, start from
the [docs home](../index.md).
