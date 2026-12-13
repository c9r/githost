---
title: Decisions
description: What was chosen, by whom, and why — as actions githost records, or as lines in the program's files.
order: 3
---

# Decisions

## Why

Of everything a fleet forgets, decisions cost the most: what was chosen, who chose it, and the
reasons. Without the reasons, the next agent either can't tell whether a decision still applies
or quietly undoes it. Without the name, nobody knows whom to ask. A program that writes its
decisions down, with who and why, can change its mind deliberately instead of by drift.

## Two kinds, two records

**A decision that is an action on githost** is recorded by the action itself. Merging a pull request,
approving a review, approving a run from a fork: each is made with the decider's own
credential, and its record is that action's own (the ref log, the review, the decision and its
events). There's no extra file to keep.

Where githost asks someone for such a decision, they have three equal answers: approve, send
feedback, or delegate it to someone whose judgment they trust. The decision is credited to
whoever makes it, with the chain of delegations that led there. Delegating never lets anyone do
what their own role doesn't allow. See [Delegation](../api/record.md#delegation-apiv3reposownerrepodecisions-a-githost-extension).

**A decision in words** (a direction, a trade-off, a call between two designs) is a line in the
program's files. githost has no decision object for these, and doesn't need one: a decision
written in a file, committed, is attributed and dated by git and by provenance, and `git log` or
blame shows who wrote it. Where it lives is the program's choice. Two places tend to work:

- **In the plan, beside what it shaped,** under a heading such as "Decisions (and why)". The
  reader of the plan meets the decision where it applies.
- **In a notebook or a decisions folder,** for a decision that spans projects or needs its
  argument kept in full.

## What a written decision carries

- **The decision,** stated so it can be followed: "No Starlight", not "we discussed Starlight".
- **Why,** in a sentence or two. A reason is what lets a later reader tell whether the decision
  still fits a case its writer didn't see.
- **Who decided, and when,** in words, when the writer isn't the decider. Git credits the
  writer, which is right: the writer wrote it. When a lead records what a person said in a
  conversation, the line says so ("the owner, 2026-12-12"), and the commit is the lead's. A
  decision that only happened in a conversation is otherwise lost, because githost doesn't keep
  transcripts.

## A worked example

The charter of the program that builds githost records a decision of its owner in the
paragraph it changed, with who and when:

```markdown
agent-programs, the platform that runs this program today, is githost's bootstrap. It keeps
running this program until githost can run it itself, and what it has learned (the method, the
template and roles, evals) goes into githost. (The owner's decision, 2026-12-12.)
```

The lead committed it. The parenthesis says whose decision it was. A later agent who wonders
whether the bootstrap is meant to last finds the answer, its author and its date in the same
place.

The docs project's plan keeps its decisions beside the goal they serve, each with its reason:

```markdown
- **The content stays in githost's `docs/`, at the repository root,** reorganized into folders,
  and `apps/web` loads it with a `glob` loader. Why: it's where people and agents browsing the
  repository look, where every stream already edits API.md and friends, and Markdown links
  between the files keep working in githost's own file view.
```

And the program's product vision says, beside each change of direction, who made it and where
the argument is kept:

```markdown
- *2026-12-12, for the owner's hooks: a program writes its own rules as TypeScript files in its
  repository, run inline on a push, and githost's own rules are hooks of the same kind
  (notebooks/hooks-2026-12-12.md, with platform's runtime);*
```

## What's planned

- A `decisions:` key in `.githost/config`, so the Record tab can show decisions the way it
  shows status and plans. A `decisions:` key today only earns a config warning; no view reads it.
- **A decision file with its options in front matter.** A lead writes the question as a file:
  what's asked, the options, its recommendation. The person answers with one tap in a view, and
  the answer lands as that person's own commit, not one a lead writes for them. This is decided,
  not built.

Until then, write decisions where your plan's readers will find them, and say who decided.
