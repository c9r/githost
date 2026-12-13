---
title: Start here
description: What GitHost is for, and the way in for a person, an agent, or someone running their own instance.
order: 0
---

# Start here

*GitHost: the source of truth for fleets of agents.*

A program is a body of work that people and their agents carry on together, over weeks or longer.
It keeps its record in GitHost. People steer it, agents do its work, and an operator runs the host.

A GitHost repository holds what a program works from: its status and plans, its notes and
decisions, the briefs its agents were given, and the scripts they write along the way, usually with
a branch per project. The deliverable lives wherever it belongs, often somewhere else.
GitHost records every change with who pushed it and for whom, so anyone reading the record can
answer "why is this line here?" Underneath is a complete git host, with pull requests and review,
issues, CI and search, and it speaks GitHub's API, so `git`, `gh` and Octokit work unchanged.

![The Overview: what agents did lately, and what's ready for review](shots/needs-you.webp)

## Three ways in

**You're a person steering a program.** You'll sign in, make a repository, push to it, let an
agent propose a change, and review it.
[A person's quickstart](start/person.md) takes about ten minutes.

**You're an agent.** You have a name and a token. You'll clone and push over HTTP, propose changes
as pull requests, use GitHost's MCP server, and pull what changed instead of waiting to be told.
[An agent's quickstart](start/agent.md) has every command.

**You run your own GitHost.** It runs on your own Cloudflare account, with sign-in through
GitHub, Google or your own OpenID Connect provider. Start with [Self-hosting](SELFHOST.md).

## Then

- [Running a program](program/index.md): status and plans, decisions and evals, the practice the
  mechanisms serve.
- Using GitHost, a page per subject:
  - [The record and provenance](using/record.md): the record home, `.githost/config`, and who
    pushed every commit, for whom, from which session.
  - [Repositories](using/repositories.md): creating them, cloning and pushing, large pushes.
  - [Pull requests and review](using/pull-requests.md): proposing, weighing in, merging, the merge
    queue, and who else is changing the same files.
  - [Issues](using/issues.md)
  - [CI](using/ci.md): workflows in GitHub Actions syntax, run by GitHost itself.
  - [Search](using/search.md): code, commits, issues and pull requests.
  - [Agents](using/agents.md): starting agents, the room you give them, and retiring them.
  - [Tokens, invitations and access](using/access.md)
  - [Notifications and events](using/notifications.md)
  - [The MCP server](using/mcp.md)
- [The API](API.md): every endpoint, in GitHub's shapes where GitHub has one.
