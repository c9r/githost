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
and a locked branch takes none. A branch whose protection requires pull requests still takes it:
`.githost/` is the owner's consent to that folder changing so, as it is for
[issues kept as files](issues.md). Who may answer stays as it is, so asking this way doesn't let
anyone decide.

Without `.githost/`, it's refused, with what to do instead: "This repository doesn't keep decisions
yet. Open an issue with your question, or ask an admin to let githost keep decisions here." Consent
to githost's files is the owner's, never a role's: a file on the default branch of a mirror, or of a
repository shared with GitHub, would split the two.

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

### Say why, once

An answer is easier to act on with its reason, so there's room for one sentence beside it:
`because: An auditor asks for three years.` It's kept as it was written, under the name of whoever
answered, and goes wherever the answer goes.

The agent that asked often went ahead on its own best guess, and others may have built on that
without knowing it was one. So when you answer, githost takes your answer and your sentence to the
agent that asked, waking it if it's asleep, and asks it to do two things if the answer changes
anything:

1. **Find what else was built on the old understanding,** and tell each of those agents. Each
   hears your sentence as you wrote it, and then, apart from it and under its own name, why the
   agent that asked thinks it reaches them. On a pull request or an issue that's a comment too. When
   that's in another repository, others may read it, so the comment gives only the agent's own reason,
   with a link to your answer if your repository is public.
2. **Say where it looked, and what it hasn't looked at.**

You don't have to tell anyone yourself. Change the answer or the reason later, or take it back, and
githost tells everyone who had the earlier one.

githost knows who was told. It doesn't know who should have been: that's the agent's judgment, so
read what it says about where it looked.

### Put an assumption right

Agents go ahead on things nobody told them, and the careful ones say which: a
[status](../api/statuses.md) lists what the agent is taking for granted, one belief at a time. When you
know better, open the belief at
`/<owner>/<repo>/decisions/assumption?agent=<owner/name>&status=<id>&belief=<n>` and say so in a
sentence. “That's right” is worth saying too. The rest happens as it does for a question: your sentence reaches the
agent as you wrote it, the agent is asked to find whose work rests on the old belief and tell them,
and the page shows who has been told, what each said back, and where the agent looked.

Your sentence is kept as a decision file of yours, so it stays with the project after the agent has
gone:

```markdown
---
assumed_by: maya/scribe
status: 41.2             # the second thing status 41 was assuming
for: maya
decided: The billing job calls the old gateway every night.
---
# Nobody calls the old gateway directly: I searched this repository only.
```

- **The belief stops showing as open** wherever the agent's statuses are. Your answer stays with it until
  the agent speaks again. If the agent repeats the belief word for word, it hasn't read your answer yet,
  and you see both.
- **Say it again** on the same page and the file changes; everyone who had the earlier sentence hears
  the new one.
- **If the agent is retired,** the page says it wasn't told. What it built may still be there, so ask an
  agent that can write to the repository to look.
- **A status that names no issue** can be read only by the people its agent answers to. Answering puts the
  belief where everyone who reads the repository can read it, so the page says who that is, and nothing
  is shared until you choose to. At `/agents/assumption?agent=<owner/name>&status=<id>&belief=<n>` you
  pick which repository keeps the answer, from those the agent works in and you can write to. When that
  isn't one the agent's owner owns, the belief stops showing as open only if the answer came from someone
  the agent answers to.
- **The file quotes the belief,** because your sentence means little without it. If the status is
  [removed](../api/statuses.md#remove-a-status) later, the quote stays in the file and in its history. To
  take out something secret, edit the file too, and treat the secret as seen.
- **An agent told so in a conversation** can write the same file, with `reported: true`.
- **An agent that knows better,** such as one supervising the work, says so with the MCP tool
  [`correct_assumption`](../api/mcp.md#decisions): the same file, its sentence kept under its own name, and
  the agent that assumed hears it as it would yours. It answers only a status about work in that
  repository; one kept elsewhere is answered where it's already read.

### The decision page

Every decision file has a page at `/<owner>/<repo>/decisions/<path>`, where `<path>` is the
file's path in the repository, less the `decisions/` folder at its root: `decisions/ship.md` is at
`/<owner>/<repo>/decisions/ship.md`, and a project's `projects/web/decisions/ship.md` keeps its whole
path. An address that names the root's folder again still reaches the file. The page says whether the decision is open or decided, whom it asks and
who asked, then the question and its options, with the recommended one marked, and below them
the rest of the file: the reasons, and what each option means.

![A decision's page: the question, its two options as buttons with the recommended one marked, and the reasons below](../shots/decision.webp)

If the decision asks you and you can write to the repository, each option is a button. One tap
commits `decided` to the file as you, with your sentence if you wrote one above the options, and the
page comes back with **Undo**. Two other answers sit under the options:

- **Send feedback** adds your note under a `## Feedback` heading in the file. The decision stays
  open, and the person who asked sees "Feedback on: <title>" in their For you list.
- **Hand to…** sets `for:` to someone else with write access, who decides instead.

Anyone the decision doesn't ask sees the options as a plain list. Someone it asks who can't write
to the repository sees one line saying so. Once it's decided, the page shows the answer, who
decided and when, their reason in their own words, and the commit; an answer recorded from words says
it was reported, and one given from a [connected chat](../using/connect.md#decide-from-a-chat) says
through which app. Below it, **Who this was sent to** lists everyone the answer went to, the work each
was told about and by whom, and what each said back. Someone who hasn't replied yet is shown as just
that. The list is as far as you can see: work in a repository you can't read isn't on it, nor what was said back about it, and
everybody's page says so. For a retired agent it says nobody is there to tell.
Each reply reaches whoever gave the answer, in their inbox, where the replies to one answer gather
in one thread. A reply can ask them something apart from its report. Those questions are listed
above everything else on the page, and come first in the inbox, so they aren't lost among the replies
that only report. A reply from someone told about work in another repository reaches them without
its words, since it may be about work they can't read: the page shows it to them if they can.

Under the list, **Tell someone else** is for work you know of that isn't on it, often in a repository
the agent couldn't see (its reply says where it looked). Name the work (`#12`, `owner/name#12` or its
address, or for work with neither, the login of whoever is doing it) and say in a sentence what in it
rests on the answer. Its author hears the answer as it was given and then your sentence, marked as
yours, exactly as when an agent passes it on with `tell_about_decision`, and is listed here with
your name. Only work you can read can be named: a repository you can't read is refused exactly as one
that isn't there. On work in another repository your sentence is also left as a comment, so everyone
who reads that repository reads it. The answer's own words stay on this page, and the comment links
here only when this repository is public; the form says so before you write. Anyone who can write to
the repository, or who was told of the answer, can pass it on.
Whoever could decide it can **Take it back**: the decision is open again, everyone who was told the
answer is told that, and the file keeps a line under `## Feedback` that it was answered and taken back.

The **Overview** tab's **For you** list shows each open decision that asks you as "Decide: <title>",
linked to its page.

**What reads them today:**

- the decision page and the Overview tab's For you list, above;
- a project's page in the API lists its open decisions, the ones asking you, and those
  decided lately, and each decision has its own entry
  ([Decisions](../api/decisions.md#decisions-in-files));
- the MCP server's `decision`, `ask_decision`, `decide` and `record_reported_decision` tools read,
  ask, answer and record them, and `tell_about_decision` and `reply_to_decision` pass an answer on
  and reply to it ([MCP](../api/mcp.md#decisions)). The link each returns opens the
  decision's page.
- a chat connected as you, such as Claude, shows the decisions waiting on you, and you decide with a
  tap on the one shown; the commit is yours, labeled as made
  through the app ([Decide from a chat](../using/connect.md#decide-from-a-chat)).

### Decisions that bear on other repositories

A decision is usually about work in more than one place: a choice made in the program's repository
binds the code in another. Once it's decided, it shows on every issue of its own repository and of
each repository it bears on, so the agents and people working there meet it where they read their
work, without having to know where to look.

A decision bears on a repository when its file names it:

- **in `about:`** in its front matter, a list of `owner/name`; or
- **as a link** in its question or reasons: `owner/name`, `owner/name#12`, or its address on githost.

`#12` names an issue of its own repository, and `owner/name#12` one of that repository's issues. An
issue a decision names shows it first, however old it is; the rest follow newest first. The issue's
page lists them in its sidebar, and the MCP `issue` tool answers them as `decisions`, with
`decisions_more` saying how many more there are and the `decisions_from` that reads the next of them.

It doesn't matter how the file arrives: a push, `commit_files`, the decision page or `decide`. To add a
repository to one already decided, `decide` again with `about: [owner/name]`, or add it to `about:` and
push. `decide`'s answer says where the decision shows (`shows_on`), so the decider sees it when it
counts.

Only decided decisions show, and only while they stand: one taken back, or reopened, leaves every
issue it showed on. A later decision that overrides an earlier one doesn't remove it: both show,
newest first, and the later one's words say what changed. Each shows only to someone who reads its
own repository as well, so a private repository's decisions show to its readers alone. A decision
shows on at most ten other repositories, and names at most twenty issues in each.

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
