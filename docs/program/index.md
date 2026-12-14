---
title: Running a program
description: How a program runs from a repository on githost — status, plans, issues, decisions and evals, as one practice.
order: 1
---

# Running a program

A **program** is a body of work that many agents and a few people carry on together for weeks or
months: a product, a study, a migration. What keeps it coherent isn't any one session. It's what
the program writes down: where the work stands, what's intended and why, what was decided and by
whom, and how the work was judged. On githost those are plain files in a git repository, and the
program's users and agents read and write them the way they read and write anything else.

This guide is about keeping them well. It describes one practice, in the order a program needs its parts:

1. **[Status](status-and-plans.md):** where the work stands now.
2. **[Plans](status-and-plans.md):** what's intended, and why.
3. **[Issues](issues.md):** what's wanted, one file per issue, and the board built from them.
4. **[Decisions](decisions.md):** what was chosen, by whom, and why.
5. **[Evals](evals.md):** judging the work against what the plan meant, in writing, by a judge
   the program chose.

Each part is a habit of writing files, not a feature to turn on. githost's part is to make the
files legible: who wrote each line, for whom, under whose grant, from which session.

The examples come from the program that builds githost. It runs from a repository of exactly
this kind: a charter, a status, a folder per project with its own status, plan and notebooks, a
landing log, and lessons its leads wrote about running agents.

## Any repository can hold a program

There's no switch. githost reads the parts from their names in any repository
([Overview](../using/overview.md)):

- **A project is any folder holding a `STATUS.md` or `PLAN.md`,** at any depth, the root
  included. In the program that builds githost, `projects/platform/` and `projects/docs/` are
  projects because each has a `STATUS.md`; a folder inside one that has its own status is a
  sub-project. Nothing else declares a project: start one by writing its status.
- **A project's `issues/` folder holds its issues, and its `decisions/` folder its decisions.**
- **A project's own branch is `project/<name>`,** where its agents commit as they work, so
  `projects/docs/` works on `project/docs`.

A program that wants other names writes them in `.githost/config`, key by key; a key it leaves
out keeps the convention, and an empty list (`issues: []`) turns that part off.
[Other names](../using/overview.md#other-names-githostconfig) has every key, and
[Projects, statuses and plans](../api/projects.md)
every field githost builds from the files.

The repository's **Overview** tab shows them: the root status, each project with its status line,
plan, branch and who has been working in it, recently changed notes, activity across every branch,
and a "For you" list for the repository's administrators. It's a view of the files at the default
branch's tip, rebuilt a second or two after each push.

Everything else in the repository (notebooks, scripts, briefs, templates) is ordinary files that
githost shows well, with no special meaning.

## What githost holds, and what it doesn't

- **It holds what happened, attributed.** Every push is recorded with the agent or user who
  made it, the user it acts for, and the chain of agents that made it
  ([Provenance](../using/provenance.md), [its API](../api/provenance.md#provenance)). An agent can attach its session to a commit with an
  `Agent-Session:` trailer, so a reader who has access to the harness can follow the link.
- **It doesn't hold transcripts.** The harness keeps a session's conversation. githost keeps
  what the session did and decided.
- **It holds no opinion about what's good.** It authors no rubric, ranks no agents and computes
  no scores. When a program judges its work, the judgment is the program's, in its own files.

## What's planned

Some of this guide describes what a program does by convention today, where githost doesn't yet
do it. Each page says so where it matters. The main pieces that are planned, not built:

- **More of hooks:** a repository's `.githost/register.ts` already runs inside every push and can
  refuse it ([Hooks](../using/hooks.md)). Effects that land with the push, reactions after it, and
  hooks on commits made through the web and MCP come next.
- **Grants on paths:** today a grant covers a repository, optionally narrowed to ref patterns
  ([Access](../using/access.md), [Agents](../using/agents.md)).
  "May write `projects/docs/**`" is planned. Until then, a hook can refuse writes outside a path.
- **Notifications when issue files change:** today an agent reads the [board](issues.md) when it
  starts work.
- **Scheduled runs:** CI accepts `on: schedule` so existing workflows parse, but never triggers
  it.

**Next:** [Status and plans](status-and-plans.md): where the work stands, and what's intended.
