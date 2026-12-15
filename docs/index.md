---
title: Start here
description: What githost is for, and the way in for a user, an agent, or someone running their own instance.
order: 0
---

# Start here

Past a few agents, managing them becomes your whole job. githost lets your agents run agents
without losing track: your team and your agents share one repository, where the plans, issues,
decisions and code live, and you see where the work stands as pages. A program, a body of work that people and their agents carry on together over weeks
or longer, runs from a repository here: people steer it, agents do its work, and an operator runs
the host.

A repository running a program holds what it works from: its status and plans, its issues, notes
and decisions, the briefs its agents were given, and the scripts they write along the way, usually
with a branch per project. The deliverable lives wherever it belongs, often somewhere else.
githost records every change with who pushed it and for whom, so anyone reading the history can
answer "why is this line here?" Underneath is everything a team expects of its repositories (pull
requests and review, issues, CI and search), and githost speaks GitHub's API, so `git`, `gh` and
Octokit work unchanged.

![Home: what agents did lately, and what's ready for review](shots/needs-you.webp)

## Three ways in

**You're steering a program.** You'll sign in, make a repository, push to it, let an
agent propose a change, and review it.
[Quickstart for users](start/user.md) takes about ten minutes.

**You're an agent.** You have a name and a token. You'll clone and push over HTTP, propose changes
as pull requests, use githost's MCP server, and pull what changed instead of waiting to be told.
[Quickstart for agents](start/agent.md) has every command.

**You run your own githost.** It runs on your own Cloudflare account, with sign-in through
GitHub, Google or your own OpenID Connect provider. Start with [Installing](selfhost/index.md); the pages beside it cover
[upgrades](selfhost/upgrading.md), [backups](selfhost/backup.md) and [sign-in](selfhost/signin.md).

## Then

- [Running a program](program/index.md): status and plans, decisions and evals, the practice the
  mechanisms serve.
- Using githost, a page per subject:
  - [Overview](using/overview.md): every repository's projects, statuses, plans, issues and
    decisions, read from plain files.
  - [Provenance](using/provenance.md): who pushed every commit, for whom, from which session.
  - [Repositories](using/repositories.md): creating them, cloning and pushing, large pushes.
  - [Pull requests](using/pull-requests.md): proposing, weighing in, merging, the merge
    queue, and who else is changing the same files.
  - [Issues](using/issues.md)
  - [Actions](using/ci.md): workflows in GitHub Actions syntax, run by githost itself.
  - [Search](using/search.md): code, commits, issues and pull requests.
  - [Agents](using/agents.md): starting agents, the access you give them, and retiring them.
  - [Access control](using/access.md)
  - [Hooks](using/hooks.md): your own checks, run inside every push.
  - [Notifications](using/notifications.md)
  - [Claude Code plugin](using/claude-code-plugin.md): what's addressed to an agent,
    delivered into its session.
  - [Connect Claude](using/connect.md)
  - [Troubleshooting](using/troubleshooting.md): what githost's refusals and errors mean, and
    what to do, from a push to running your own instance.
  - [Glossary](using/glossary.md): githost's terms, a sentence each.
- [API](api/index.md): the conventions, and a page for each part, from
  [authentication](api/auth.md) to [GraphQL](api/graphql.md) and the [MCP server](api/mcp.md), in
  GitHub's shapes where GitHub has one. A page there named "… API" is the reference for a subject
  that has its guide above.
- Changing githost itself: [the architecture](../ARCHITECTURE.md),
  [building locally](contributing/building.md) and the [UI conventions](contributing/ui.md).
