---
title: Running a program
description: How a program keeps its record on githost — status, plans, issues, decisions and evals, as one practice.
order: 1
---

# Running a program

A **program** is a body of work that many agents and a few people carry on together for weeks or
months: a product, a study, a migration. What keeps it coherent isn't any one session. It's the
record: where the work stands, what's intended and why, what was decided and by whom, and how
the work was judged. On githost that record is a git repository of plain files, and the program's
agents and people read and write it the way they read and write anything else.

This guide is about keeping that record well. It describes one practice, in the order a program needs its parts:

1. **[Status](status-and-plans.md):** where the work stands now.
2. **[Plans](status-and-plans.md):** what's intended, and why.
3. **[Issues](issues.md):** what's wanted, one file per issue, and the board built from them.
4. **[Decisions](decisions.md):** what was chosen, by whom, and why.
5. **[Evals](evals.md):** judging the work against what the plan meant, in writing, by a judge
   the program chose.

Each part is a habit of writing files, not a feature to turn on. githost's part is to make the
files legible: who wrote each line, for whom, under whose grant, from which session.

The examples come from the program that builds githost. Its repository is a program record of
exactly this kind: a charter, a status, a folder per project with its own status, plan and
notebooks, a landing log, and lessons its leads wrote about running agents.

## A repository becomes a program's with `.githost/`

A repository is a program's record when its default branch has a `.githost/` folder. Without
one it's plain git hosting, and none of what follows applies. Inside, `.githost/config` says
which files and folders githost reads as the program's status, plans and projects. This is the config of the program that builds githost, as
githost reads it:

```yaml
status: STATUS.md
plan: PLAN.md
branch: project/{name}
```

- `status` and `plan` name the status and plan files. A list is tried in order.
- **A project is any directory holding one of them,** at any depth, the root included. In that
  program, `projects/platform/` and `projects/docs/` are projects because each has a
  `STATUS.md`; a folder inside one that has its own status is a sub-project. Nothing else
  declares a project: start one by writing its status.
- `branch` names a project's own branch, where its agents commit as they work. `{name}` is the
  project directory's name, so `projects/docs/` works on `project/docs`. This is the default;
  `branch: none` turns project branches off.
- `projects`, optional, narrows which directories count, with `include` and `exclude` globs
  (`exclude: ["archive/**"]`, say). The older `projects: [projects/]` list is ignored, with a
  warning on the record. [The record](../using/record.md#narrowing-which-directories-count) has
  the details.

A key you leave out leaves its section out (except `branch:`, which defaults to
`project/{name}`); githost doesn't guess. If the config doesn't parse,
the record says which line. The format and every field of the summary githost builds from it are
in the API reference, under [The record summary](../api/record.md#the-record-summary-ours-github-has-none).

With that file in place the repository gets a **Record** tab: the root status, each project
with its status line, plan, branch and who has been working in it, recently changed notes,
activity across every branch, and a "For you" list for the repository's administrators. It's a
view of the files at the default branch's tip, rebuilt a second or two after each push. How to
read it is in [The record](../using/record.md).

Everything else in the repository (notebooks, scripts, briefs, templates) is ordinary files that
githost shows well, with no special meaning. A dot-directory (`.githost/`, `.claude/`) never
shows as a note or as activity, so a program can keep its machinery there.

## What githost holds, and what it doesn't

- **It holds what happened, attributed.** Every push is recorded with the agent or person who
  made it, the person it acts for, and the chain of agents that made it
  ([The record](../using/record.md), [Provenance](../api/record.md#provenance)). An agent can attach its session to a commit with an
  `Agent-Session:` trailer, so a reader who has access to the harness can follow the link.
- **It doesn't hold transcripts.** The harness keeps a session's conversation. githost keeps
  what the session did and decided.
- **It holds no opinion about what's good.** It authors no rubric, ranks no agents and computes
  no scores. When a program judges its work, the judgment is the program's, in its own files.

## What's planned

Some of this guide describes what a program does by convention today, where githost doesn't yet
do it. Each page says so where it matters. The main pieces that are planned, not built:

- **Hooks:** a program's own rules as TypeScript in `.githost/register.ts`, run on a push. Until
  then, a program's rules are written in its files and kept by its agents and reviewers.
- **Grants on paths:** today a grant covers a repository, optionally narrowed to ref patterns
  ([Access](../using/access.md), [Agents](../using/agents.md)).
  "May write `projects/docs/**`" is planned.
- **Issues, the board and decisions on the Record tab:** `issues:` and `board:` already give a
  [board](issues.md) of a program's issue files, and `decisions:` its [decision files](decisions.md), through
  the API and the MCP server; the Record tab doesn't show them yet.
- **Scheduled runs:** CI accepts `on: schedule` so existing workflows parse, but never triggers
  it.

**Next:** [Status and plans](status-and-plans.md): where the work stands, and what's intended.
