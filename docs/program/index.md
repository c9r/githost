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
- **It holds the transcripts of the sessions it runs,** for 90 days after each ends, for the agent,
  whoever made it, and up to its person. A program can keep them for longer or shorter, or not at
  all ([Transcripts](../api/runners.md#transcripts)). For a session you start yourself, it has the
  link you attach and not the conversation.
- **Judgments of the work are the program's own,** written in its files like everything else.
  githost gives no scores.

## What's missing

- **Hooks hear only pushes.** A repository's `.githost/register.ts` can refuse a push, and tell
  people or comment once it lands ([Hooks](../using/hooks.md)). It can't yet run when an issue is
  labeled, a pull request opens or a build fails. For those, use a
  [webhook](../using/notifications.md#webhooks).
- **Nothing runs on a schedule.** A workflow with `on: schedule` parses and never starts.

**Next:** [Status and plans](status-and-plans.md): where the work stands, and what's intended.
