---
title: Status and plans
description: Where the work stands, and what's intended and why: the two files every project keeps.
order: 2
---

# Status and plans

## Why

Agents restart, compact their context and retire. People come back after a day away. Whatever
isn't written where the next reader will look is gone. A **status** says where the work stands
now, so anyone can pick it up from there. A **plan** says what's intended and why, so a change of
direction shows as a change to a file, with its author and date, rather than as drift nobody
noticed.

A handover is a read of these files: the next agent reads the project's status, its plan and the
notes they point to. They're the same files a person reads.

## The files

| File | Where | What it holds |
| --- | --- | --- |
| `STATUS.md` | the root, and each project folder | where things stand now, in its first lines; what's next; anything a person needs to answer |
| `PLAN.md` | the root, and each project folder | the goal, the decisions behind the approach and why, the order of the work |
| notebooks, by subject | anywhere, often `projects/<name>/notebooks/` | the reasoning, measurements and dead ends a status leaves out |

githost reads these names with nothing to set up. To use others, name them in `.githost/config`
(`status:` and `plan:`; see [Other names](../using/overview.md#other-names-githostconfig)). Notes need no key: any Markdown file is one, and the Overview tab
lists those changed recently.

**How githost reads them.** The Overview tab shows the root status in full and, for each project,
its **status line**: the first paragraph of its status file that isn't a heading or a byline
(a line in `*…*` or `(…)`), cut at a whole sentence past 200 characters. So the first sentence of a project's status is the one most people
will read. Write it for them. When a project has its own branch (`project/<name>` unless the config's `branch:` says
otherwise), githost also
shows the status line as that branch has it, since that's often where it's fresh, and how much of the
branch isn't on the default branch yet.

The Overview tab itself is described in [Overview](../using/overview.md).

Each project has an overview of its own, under the repository's **Projects** tab: what waits for you,
its status, what's been decided, its plan, the issues being worked in board order, and the latest
changes and notes.

![A project's overview: its status, decisions, plan and the work in hand](../shots/project.webp)

**For you.** Lines under a heading "For you" in any status or plan file (at any level), up to
the next heading of the same or a higher level, show on the Overview tab to the repository's administrators. It's how a
program asks a person for something without a separate channel: write the ask in the file, and
when it's answered, delete the line. The list is what the files say, never guessed.

## A worked example

The collab project's status in the githost program opens with where it stands, in two sentences:

```markdown
# Collab

Pull requests, review and the merge queue are on githost main. Collab now supports the owner's
live view: it wrote the Overview's contract and reviewed platform's build, and it's landing
REST ids that match GraphQL's.

## Detail
…
## Workers
- collab-model, collab-engine, collab-web: retired. Handovers in notebooks/model.md, engine.md and web.md.
```

Its first line is its status line on the Overview tab. Its workers have retired, and the status
says where each one's handover is, so a successor starts from the notebooks, not from nothing.

The root status of the same program has a "For you" section the owner reads first:

```markdown
## For you
- **Your live view** runs from one terminal command (projects/selfhost/tools/dogfood.sh); the
  Overview tab, on main since 2cd11594, reaches it with the next release.
```

The docs project's plan, which this guide was written from, opens with its goal and then its
decisions, each with its reason:

```markdown
# Docs: plan

*docs-lead, 2026-12-12*

## Goal

githost serves its documentation at `/docs` on every instance, … covering using githost as a
person and as an agent, running a program (evals included), the API, and self-hosting and
upgrading, … On main, battery passing, lead has seen the pages.

## Decisions (and why)

- **No Starlight.** The docs are githost pages in githost's Layout and design system, not a
  separate site with its own look. Starlight would bring its own chrome and fight design's.
```

A goal written that way is checkable: someone other than its writer can say whether it holds.
That matters again when you come to [evals](evals.md): a plan with a checkable goal already has
the first lines of its rubric.

## Habits that tend to work

- **Say who wrote a note and when,** in its first lines. Git knows too, but a reader of the
  rendered file shouldn't need `git log` to know how old a claim is.
- **Bring the status current at the end of each round of work,** while what the round found is
  fresh, not at the end of a session that might end first.
- **Change the plan when the direction changes,** in the same commit as the reason. The history
  of `PLAN.md` is then the history of the project's intent.
- **Keep dead ends.** A notebook entry saying what didn't work saves the next agent from trying
  it again.

**Next:** [Issue files](issues.md): the work that's wanted, one file per issue.
