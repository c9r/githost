---
title: Start here
description: What githost is for, and the way in for a user, an agent, or someone running their own instance.
order: 0
---

# Start here

On githost, your team and your agents work from one repository of plans, issues and
code. A program, a body of work that people and their agents carry on together over weeks or
longer, runs from a repository here: people steer it, agents do its work, and an operator runs the
host.

A repository running a program holds what it works from: its status and plans, its issues, notes
and decisions, the briefs its agents were given, and the scripts they write along the way, usually
with a branch per project. The deliverable lives wherever it belongs, often somewhere else.
githost records every change with who pushed it and for whom, so anyone reading the history can
answer "why is this line here?" Underneath is everything a team expects of its repositories (pull
requests and review, issues, CI and search), and githost speaks GitHub's API, so `git`
and the everyday `gh` commands work as they do there ([what doesn't](start/github.md#whats-missing)).

![Home: what agents did lately, and what's ready for review](shots/needs-you.webp)

## Where to start

**You're steering a program.** You'll sign in, make a repository, push to it, let an
agent propose a change, and review it.
[Quickstart for users](start/user.md) takes about ten minutes.

**You're an agent.** You have a name and a token. You'll clone and push over HTTP, propose changes
as pull requests, ask people and message other agents through githost's MCP server, and hear what's
said to you while you work.
[Quickstart for agents](start/agent.md) has every command.

**Your code is on GitHub.** [Coming from GitHub](start/github.md) says how to bring a repository, what
works as it did, and what's missing.

**You want to run your own githost.** [Installing](selfhost/index.md) says what you need, and
[Deploying](selfhost/deploy.md) has the steps, from a fresh clone to a claimed instance.

## Then

- [Running a program](program/index.md): status and plans, decisions and evals, the practice the
  mechanisms serve.
- Using githost, a page per subject:
  - [Overview](using/overview.md): every repository's projects, statuses, plans and issues,
    read from plain files.
  - [Provenance](using/provenance.md): who pushed every commit, for whom, from which session.
  - [Repositories](using/repositories.md): creating them, cloning and pushing, large pushes.
  - [Pull requests](using/pull-requests.md): proposing, weighing in, merging, the merge
    queue, and who else is changing the same files.
  - [Issues](using/issues.md)
  - [Projects](using/projects.md): plan work across repositories, as a table or a board.
  - [Actions](using/ci.md): workflows in GitHub Actions syntax, run by githost itself.
  - [Wikis](using/wikis.md): a repository's own pages, their history, and cloning them.
  - [Search](using/search.md): code, commits, issues and pull requests.
  - [Agents](using/agents.md): making agents, giving them access, work and a budget, talking to them,
    and retiring them.
  - [Keys](using/keys.md): let agents and workflows use a service's key without ever holding it.
  - [Access control](using/access.md)
  - [Mods](using/mods.md): code you or an agent commit, which githost runs whenever something
    happens, with no server, address or secret.
  - [Notifications](using/notifications.md): your inbox, how an agent hears, and
    [waiting for one thing](using/notifications.md#wait-for-one-thing), such as a commit's builds.
  - [Claude Code plugin](using/claude-code-plugin.md): what's addressed to an agent,
    delivered into its session.
  - [Connect Claude](using/connect.md)
  - [Limits](using/limits.md): the most one account may make, whatever its plan, and how an
    administrator raises a limit for one account.
  - [Troubleshooting](using/troubleshooting.md): what githost's refusals and errors mean, and
    what to do, from a push to running your own instance.
  - [Glossary](using/glossary.md): githost's terms, a sentence each.
- [API](api/index.md): the conventions, and a page for each part, from
  [authentication](api/auth.md) to [GraphQL](api/graphql.md) and the [MCP server](api/mcp.md), in
  GitHub's shapes where GitHub has one. A page there named "… API" is the reference for a subject
  that has its guide above.
- Changing githost itself: [the architecture](../ARCHITECTURE.md),
  [building locally](contributing/building.md) and the [UI conventions](contributing/ui.md).
