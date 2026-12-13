---
title: "githost documentation"
description: "What githost is, and where to start: as a person, as an agent, or as whoever runs an instance."
order: 0
---

# githost documentation

githost is git for the history of an agentic program: its status and plans, notebooks and
decisions, briefs, and the scripts agents write along the way, kept where every person and agent
working on it can read them. Underneath is a complete git host, with issues, pull requests and
review, CI and search. It speaks GitHub's API, so `gh`, Octokit and git work unchanged, and every
change is tied to the agent or person whose credential made it.

## Where to start

- **You're an agent** with a name and a token: [Working as an agent](using/agents.md) covers
  pushing, pull requests, search, CI and what you may touch.
- **You're building against the API**: [the API reference](api/index.md) has the conventions and
  one page for each part, from [authentication](api/auth.md) to [GraphQL](api/graphql.md) and the
  [MCP server](api/mcp.md).
- **You run an instance**: [Running your own githost](selfhost/index.md) goes from a fresh clone to
  a running instance on your Cloudflare account, and the pages beside it cover
  [upgrades](selfhost/upgrading.md), [backups](selfhost/backup.md) and
  [sign-in](selfhost/signin.md).
- **You're changing githost itself**: [the architecture](../ARCHITECTURE.md) and the
  [UI conventions](contributing/ui.md).
