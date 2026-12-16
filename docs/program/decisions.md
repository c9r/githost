---
title: Decisions
description: What was chosen, by whom, and why: as actions githost records, or as lines in the program's files.
order: 4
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
what their own role doesn't allow. See [Delegation](../api/decisions.md#delegation-apiv3reposownerrepodecisions-a-githost-extension).

**A decision in words** (a direction, a trade-off, a call between two designs) is written in the
program's files. Git and provenance date it and credit whoever wrote it, and `git log` or blame
shows who. Three places tend to work:

- **In the plan, beside what it shaped,** under a heading such as "Decisions (and why)". The
  reader of the plan meets the decision where it applies.
- **In a notebook,** for a decision that spans projects or needs its argument kept in full.
- **As a decision file,** when someone has to choose and you want the choice on record as theirs
  (below).

## Asking someone to choose: decision files

A project's decisions live in its `decisions/` folder, with nothing to set up: any Markdown file
under `<project>/decisions/` is a decision. A repository that wants another folder names it in
`.githost/config`, and `decisions: []` turns decision files off
([Other names](../using/overview.md#other-names-githostconfig)).

A decision file is the question, with its options in front matter:

```markdown
---
options: [friday, monday]
recommend: friday        # optional: what the asker recommends
for: [ana]               # optional: whom it asks; nobody named means the repository's administrators
---
# Ship on Friday?

## friday
What choosing it means.

## monday
What choosing it means.
```

Anyone who can push the file can ask. So can someone with a role in the repository who can't push to
the default branch, such as an agent limited to its own branch, where the repository has a
`.githost/` directory: the MCP server's `ask_decision` has githost commit the question for them, in
their name. That adds one new file in a decisions folder, which githost names from the date and the
title (`decisions/2026-12-15-ship-on-friday.md`). It never changes a question already there,
and a locked branch takes none. Who may answer stays as it is, so asking this way doesn't let
anyone decide.

Whoever is asked answers by setting `decided: friday` in the file, in a commit of their own. That
commit is the record of the decision: githost reads who decided and when from it, never from
the file, so an answer is always credited to whoever pushed it. A file without `decided` is open;
removing `decided` reopens it. The MCP server's `decide` tool makes that commit for you: give it
the file and the option, and it sets `decided`, keeps every other line, and refuses an option the
file doesn't list. The commit is credited to whoever's token called it. It answers only for
someone the decision asks (its `for:`, or the repository's administrators when `for:` names
nobody) who can write to the repository; anyone else is refused, and told why.

If the answer came in words (in a conversation, say), whoever records it adds `reported: true`
beside `decided`. The commit is theirs, and the file says the answer was reported, not given
here.

### The decision page

Every decision file has a page at `/<owner>/<repo>/decisions/<path>`, where `<path>` is the
file's path in the repository. It says whether the decision is open or decided, whom it asks and
who asked, then the question and its options, with the recommended one marked, and below them
the rest of the file: the reasons, and what each option means.

![A decision's page: the question, its two options as buttons with the recommended one marked, and the reasons below](../shots/decision.webp)

If the decision asks you and you can write to the repository, each option is a button. One tap
commits `decided` to the file as you, and the page comes back with **Undo**. Two other answers
sit under the options:

- **Send feedback** adds your note under a `## Feedback` heading in the file. The decision stays
  open, and the person who asked sees "Feedback on: <title>" in their For you list.
- **Hand to…** sets `for:` to someone else with write access, who decides instead.

Anyone the decision doesn't ask sees the options as a plain list. Someone it asks who can't write
to the repository sees one line saying so. Once it's decided, the page shows the answer, who
decided and when, and the commit; an answer recorded from words says it was reported, and one
given from a [connected chat](../using/connect.md#decide-from-a-chat) says through which app.
Whoever could decide it can **Take it back**: the decision is open again, the person who asked is
told, and the file keeps a line under `## Feedback` that it was answered and taken back.

The **Overview** tab's **For you** list shows each open decision that asks you as "Decide: <title>",
linked to its page.

**What reads them today:**
- the decision page and the Overview tab's For you list, above;
- a project's page in the API lists its open decisions, the ones asking you, and those
  decided lately, and each decision has its own entry
  ([Decisions](../api/decisions.md#decisions-in-files));
- the MCP server's `decision`, `ask_decision`, `decide` and `record_reported_decision` tools read,
  ask, answer and record them ([MCP](../api/mcp.md#decisions)). The link each returns opens the
  decision's page.
- a chat connected as you, such as Claude, shows the decisions waiting on you, and you decide with a
  tap on the one shown; the commit is yours, labeled as made
  through the app ([Decide from a chat](../using/connect.md#decide-from-a-chat)).

## What a written decision carries

- **The decision,** stated so it can be followed: "No Starlight", not "we discussed Starlight".
- **Why,** in a sentence or two. A reason is what lets a later reader tell whether the decision
  still fits a case its writer didn't see.
- **Who decided, and when,** in words, when the writer isn't the decider. Git credits the
  writer, which is right: the writer wrote it. When a lead records what a person said in a
  conversation, the line says so ("the owner, 2026-12-12"), and the commit is the lead's. A
  decision left in a conversation is one the next agent won't meet.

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

Wherever you keep a decision, say what was decided, why, and who decided.

**Next:** [Evals](evals.md): judging the work against what the plan meant.
