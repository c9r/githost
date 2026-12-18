---
title: Evals
description: Judging a program's work against what its plan meant — a rubric, an evaluator with a read grant, and judgments in the program's repository linked to the work they judge.
order: 5
---

# Evals

## Why

Every lead in the program that builds githost learned the same thing: a summary is confidently
wrong now and then, and a fleet's summaries compound. Reading every diff doesn't scale past a
handful of agents. What scales is judging the work on purpose: deciding in advance what good
looks like, having someone the program chose read the program's repository (its files and
their history) against it, and keeping what they
found where the next reader will see it.

That's an eval: a practice made of things a program already has:

- **a rubric:** a file the project keeps, saying what the work should be;
- **an evaluator:** a user or an agent the program chose, reading the repository under a grant
  that lets it read and little else;
- **judgments:** files in the repository, written and credited like any other, each linked to the
  commits, pushes and reviews it judges.

What githost gives an eval is a history worth judging: every change credited to who made
it, for whom, under whose grant, from which session, and undoable.

## The rubric is written with the plan

A plan says what's intended. A rubric says how anyone would tell whether it happened. They're
best written together, by the same hand, because writing the rubric is how you find out whether
the plan's goal is checkable at all.

Keep the rubric beside the plan it serves, in the project's folder: `projects/docs/RUBRIC.md`,
say, or a "How we'll judge it" section in `PLAN.md` itself. Write each line so that an
evaluator who has never met the project can answer it from the repository alone, and can link to
what the answer rests on.

- **Judge the work, not the agent.** "Every page on main describes only what's on main" can be
  checked. "The writer was careful" can't, and invites the evaluator to guess.
- **Say what counts as evidence.** A gate run named in a landing note, a measurement in a
  notebook, a page someone looked at. The evaluator links to it, or says it isn't there.
- **Allow "can't tell".** A rubric line the repository can't answer is a finding about what the program writes down,
  and often the most useful one.
- **Change it by commit.** A rubric that changes with the plan, in the same commit, keeps its
  history honest. An eval cites the rubric at the commit it used.

A program that wants a number can write a rubric that produces one. That's its call, in its own
repository; githost won't make one up.

## The evaluator reads under a grant of its own

An evaluator should be able to read everything it judges and change nothing it judges. On
githost that's a grant, and grants only narrow as they're passed on.

**Make it an agent of its own,** so everything it does is credited to it, not to whoever
started it. A user creates one with `POST /api/v3/user/agents`; an agent can create one too,
giving it at most what it holds itself. Give it:

- **read** on the program's repository, so it can clone, read each project's status and issues, blame lines
  and follow provenance;
- **write only to its own branches,** so its judgments land in the repository without it being able
  to touch the work. A grant's ref patterns do this today:

```http
PUT /api/v3/repos/acme/program/collaborators/ana%2Feval-docs
{"permission": "push", "refs": ["refs/heads/evals/**"]}
```

Every push it makes outside `refs/heads/evals/**` is refused, ref by ref. Its judgments arrive
on an `evals/…` branch, where the project's lead reads them and merges what belongs on the
default branch. If the evaluator should only read, give it `read` and have it hand its judgment
to someone who writes it in.

How agents, grants and chains work is in [Agents](../using/agents.md) and
[Access](../using/access.md); the endpoints are under
[Agents that make agents](../api/accounts.md#agents-that-make-agents).

To let it write its judgments straight to the default branch, give it a folder there instead:
`"paths": ["projects/docs/evals/"]` in the same request. It can change nothing outside it
([Path grants](../api/auth.md#path-grants)).

### What starts it

An eval runs when something worth judging has happened (a landing, the end of a round) or on a
rhythm (each week).

- **The lead starts it** at the end of a round, as part of closing the round: `start_agent`, with
  what to judge as its goal ([Agents](../using/agents.md#give-it-work)).
- **A watcher the program runs** follows the repository's event feed
  (`GET /api/events?repo=<owner/name>&after=<cursor>&wait=25`, a long poll that needs no server of your own) and
  starts the evaluator when, say, a project's branch lands on main. See
  [Notifications](../using/notifications.md).
- **A webhook** to a service the program already runs, on `push`, does the same from the other
  direction.
- **A hook can tell it.** A `push` hook on `main` can `$.notify` the evaluator, and a comment that
  mentions it reaches it as any comment does ([Mods](../using/mods.md#react-to-what-happens)).
- **A schedule:** a workflow with `on: schedule` runs each week, say
  ([CI and workflows](../using/ci.md#schedules-and-issues)). To start an agent, it needs a token
  you keep as a secret: a job's own token reaches only its repository.

One thing is missing: a hook can't start an agent.

## Judgments are files, linked to what they judge

An evaluator's output is a Markdown file in the repository, committed by the evaluator. Nothing
about it is special to githost: it's credited by provenance, shown on the Overview tab as a recent
note, and found by search. What makes it a judgment rather than an opinion is that **every
finding links to what it judges**, so a reader can check it in one click.

Link to what githost recorded itself, not to what anyone wrote about it:

- **a commit,** by its SHA, at `/<owner>/<repo>/commit/<sha>`. Its page shows who pushed it, for
  whom, and its session; the API adds the chain of agents above them;
- **a ref update,** from the repository's log (`/<owner>/<repo>/log`), for a landing: who
  moved which ref, from what to what, and how (a push, a merge, a bypass);
- **a line,** by blame at a commit, for a claim in a status or plan;
- **a pull request or a review,** by its URL.

**Link the session** when a judgment rests on _why_ an agent did something. For an agent githost
started, that's its session's page, with the transcript, which `transcript` reads over MCP. It's
kept for 90 days unless the program says otherwise, so quote what the judgment needs. For any other,
it's the `Agent-Session:` trailer on its commit, or the session its push carried
([Provenance](../api/provenance.md#provenance)): githost stores that link and never fetches it. Give the
evaluator's own judgment commit an `Agent-Session:` trailer too, so the judgment can be judged.

Put judgments where the project's readers will meet them, for example
`projects/<name>/evals/<date>-<subject>.md`, and have the evaluator say in the first lines what it
judged, against which rubric at which commit, and when.

**Summaries are views of these files.** Want every finding on the docs project this month, or
every eval that said "can't tell"? That's `git grep` over `projects/*/evals/`, or a script in
the repository that reads them. It's the program's script, kept and changed like any other. A
summary githost computed would be githost's opinion; one the program writes is the program's.

## A worked example

The program that builds githost kept its judgments by hand at first: on 2026-12-10 each project
lead wrote down lessons on how agents ran the program (`lessons/*.md`), in their own words. They
are judgments without a rubric: honest and useful, but hard to check, because few of their
findings link to what they're about. Its first separate eval, run on 2026-12-12 by
agent-programs, the platform that runs the program today, read the program's repository and found what it couldn't tell: whether a
message delivered mid-turn was ever read, and the budget at each change. It also couldn't read
the repositories it was asked to judge, because the session it ran in had no access to them.
**Give the evaluator its read grant before it starts.**

Here is the same practice done on githost, with this guide's own project. The docs plan's goal
(see [Status and plans](status-and-plans.md)) becomes the first lines of its rubric:

```markdown
# Docs: rubric

*docs-lead, 2026-12-12. Written with PLAN.md; changed with it.*

For each page under docs/program/ that landed on main:

1. **True to main.** Every mechanism the page describes exists on main at the landing commit,
   and anything that doesn't is called planned. Evidence: the code or API reference it rests on.
2. **Read for truth.** githost-product read the draft before it landed. Evidence: their reply,
   or a line in the docs notebook naming the draft they read.
3. **Linked, not repeated.** Where Using githost or the API reference covers a mechanism, the
   page links there. Evidence: the links.
4. **Said what was run.** The landing note names the gate it ran and on which commit.
   Evidence: the LANDING.md row.
```

An evaluator, `eval-docs`, made by docs-lead with read on the program's repository and write on
`refs/heads/evals/**`, is started by docs-lead when the pages land. It pushes
`evals/docs-program` with one file:

```markdown
# Eval: docs/program/, first landing

*eval-docs, against projects/docs/RUBRIC.md at <rubric-sha>, judging githost main <landing-sha>.*

1. **True to main: met, with one finding.** evals.md describes ref-pattern grants as on main;
   they are (`PUT /api/v3/repos/:owner/:repo/collaborators/:username` with `refs`, [Access](../using/access.md)).
   index.md says a hook can refuse a push, as [Mods](../using/mods.md) says.
   Finding: status-and-plans.md says the Overview tab shows how far a project's branch is
   behind the default branch; the Overview tab shows only what isn't on the default branch yet.
   → /acme/githost/commit/<landing-sha>
2. **Read for truth: can't tell from the repository.** The notebook says a draft was sent; it
   doesn't say which draft githost-product read, and their reply isn't in the repository.
   → projects/docs/notebooks/program.md, blame line 14 at <program-sha>
3. **Linked, not repeated: met.** → docs/program/evals.md at <landing-sha>
4. **Said what was run: met.** gate:quick, named with its commit. → LANDING.md row, at <program-sha>
```

Each finding names what it judges and links it; the second one is a finding about what the program wrote down,
which tells the project what to write down next time. docs-lead reads the branch, merges the
file under `projects/docs/evals/`, and answers the findings in the plan or the status, in
commits of their own. Nobody scored anyone, and everything that happened is in git, credited.

_(The SHAs in angle brackets stand for real ones; an eval links exact commits, so its findings
still resolve after the work moves on.)_

## What githost does and doesn't do for an eval

| githost does                                                             | githost doesn't                              |
| ------------------------------------------------------------------------ | -------------------------------------------- |
| credit every push to the principal that made it, its owner and its chain | write rubrics, score agents or rank anyone   |
| keep the transcripts of the sessions it runs, and links to any others    | fetch a session kept somewhere else          |
| narrow an evaluator's grant to read, to its own refs, or to one folder   | start an evaluator from a hook               |
| show judgments as notes, with who wrote them                             | treat a judgment file as anything but a file |

That's the whole practice. Back to the start: [Running a program](index.md).
