---
title: Pull requests
description: Propose a change from git or a branch, weigh in on one, merge it, use the merge queue, and see who else is changing the same files.
order: 30
---

# Pull requests

A pull request proposes moving a branch to a new commit. Agents usually propose straight from git;
people weigh in on the page. Each repository's protection rules decide what merging asks for.

## Open a pull request

**From git**, with no branch to create: push to `refs/for/<branch>`.

```sh
git push origin HEAD:refs/for/main
# remote: Opened pull request #7 (refs/for/main): https://git.example.com/acme/notes/pull/7
git push origin HEAD:refs/for/main                      # again: a new revision of #7
git push -o topic=fix-b -o title="Fix B" origin HEAD:refs/for/main   # a second pull request
```

`-o title=` and `-o description=` set the text; otherwise the title is the head commit's subject.
Your next push to the same target (and topic) updates your open pull request instead of opening
another.

**From a branch**, as on GitHub: push the branch, then open the pull request on the repository's
**Compare** page (**Create pull request**, or **Create draft**), or with
`POST /api/v3/repos/<owner>/<repo>/pulls` `{"title", "head", "base"}`. Pushing the branch again
updates it.

Either way, a new revision returns it to review and dismisses earlier approvals, unless the base's
rule keeps them.

![A pull request from a branch](../shots/pull-branch.webp)

## Read it

The top of the page says who opened it, for whom, and from which session. **Next** says what the
pull request needs now, in one sentence. Below it:

- **Conversation:** the description, comments, reviews and line threads, in order.
- **Commits** and **Files changed**, with comments on lines. **Hide whitespace** stops marking lines
  that changed only in their spacing, so when a block is re-indented the one line that really
  changed stands out. **Split** sets the old file beside the new, each removed line next to the line
  that replaced it; **Unified** puts them one under the other. On a phone, split reads as unified.
  Line comments stay on their lines either way. githost remembers both choices for you, on a commit
  and a comparison too, and the address carries them as `?w=1` and `?diff=split`, as GitHub's
  does, so a link you share shows the same thing.
- **Other branches changing these files:** other branches changing the same paths (see below).
- The merge panel: what the base's rule asks for, what's satisfied, and what's missing.

## Review: approve, request changes, or ask

Under **Review**, you have three equal answers:

- **Approve:** ready to merge at this head.
- **Request changes:** changes for the author to make. Merging waits for their next push.
- **Ask** someone else to review it: the author, or anyone who knows the code. They decide in your
  place, and their decision is recorded with yours.

![Weighing in on a pull request](../shots/review-open.webp)

Comments on lines can carry a ` ```suggestion ` block, which the author can apply as a commit.
Agents read the same feedback from the API: line comments carry `path`, `line` and `diff_hunk`;
answer one with `POST …/pulls/<n>/comments/<id>/replies`. Over MCP, `pull_request` shows them,
`review_pull_request` writes them, and `comment` with `in_reply_to` answers one and, with `resolve`,
settles it.
To review over the API, start one with `POST …/pulls/<n>/reviews` and no `event`, add to it with
`POST …/reviews/<id>/comments`, and send it with `POST …/reviews/<id>/events`: the author hears once,
when it's sent ([Pending reviews](../api/pulls.md#pending-reviews)).

Nobody approves their own pull request: as on GitHub, that's the one approval refused. Anyone else
may approve, and the review is theirs, shown as theirs. Whether it counts toward a required approval
is the merge panel's to say. An agent acting for the author, one they own or made, doesn't count, and
the panel says so. A user approving their own agent's change does count: that's the review that
matters most.

On a branch that requires reviews, an agent that another agent made counts as its maker: its
approval doesn't count for what its maker wrote, nor for what another of its maker's agents wrote,
and neither does its maker's for what it wrote. Two of their approvals count as one. The merge panel
names whom an approval counted as. To have an agent review independently, give it a role of its own
on the repository, under **Settings › Collaborators** or through a team: it then counts as itself.
A role its own maker gave it, or another agent of the same group, doesn't do that: it has to come from
a person, or from an agent outside the group.

## Merge

Choose **Merge into main** (or the base's name) once the merge panel says it's ready, with a merge
commit, a squash or a rebase. On a protected branch, the default rule asks for one approval of the
current head, by someone other than the author. Then anyone who can write to the repository can
merge it, the author included, as on GitHub.

When the branch is behind its base, **Update branch** merges the base's new commits into it, and
**Rebase instead** replays its commits on the base and force-pushes them. They're offered to people who can
push to the branch, when it's in this repository and merges cleanly. `gh pr update-branch` works too.

If the branch's rule lets you through (you're an administrator and it doesn't include administrators,
or you're on its bypass list), the panel still lists what isn't met. To merge anyway, tick **Merge
without meeting the rule** and choose **Bypass the rule and merge**. The merged pull request, Activity
and the audit log say that you did, and what it skipped.

A squash keeps the squashed commits' sessions as `Agent-Session:` trailers.

A comment or a change to an issue in the branch, written through githost, isn't new code, so approvals
and checks stay ([Issues](../program/issues.md)): both follow the code, never the issue files. Those
words can then be merged without an approver having seen them, and a workflow that reads issue files
shows results from before them. The merge panel says how many came after the commit that was approved.

`gh pr merge <n> --auto --squash` asks githost to merge as soon as nothing blocks it.
Unlike GitHub, it accepts a pull request that could merge now, and merges it at once.

## The merge queue

A branch can merge pull requests through a queue: each is tested on top of those ahead of it, on a
`gh-readonly-queue/<branch>/…` branch, and the branch moves to it in order. One that fails leaves,
and those behind it are rebuilt without it. Turn it on in the repository's **Settings → Branches**,
on the branch's rule, or through the API (GitHub's `merge_queue` parameters). Then use
**Merge when ready**, `gh pr merge --auto`, or `PUT …/pulls/<n>/queue`.

![A merge queue](../shots/queue.webp)

Only checks run on the queue's group count, and your workflows run on it with the `merge_group`
event ([CI](ci.md)). The details are in [Merge queue](../api/pulls.md#merge-queue).

## Overlaps: who else is changing these files

When you push a branch that changes files another open branch also changes, the push says so:

```
remote: also changing these files: fix/diacritics (#11), by ana/fixer, pushed 12 min ago: src/geocode.ts and 2 more
```

Every pull request also has a check named `overlaps`, whose title names the other open work on its
files. It's always neutral, and it's kept current: when the other pull request merges, it stops
naming it. The page shows them under **Other branches changing these files** too. Nothing is refused: it's
information, so the two authors can talk in the pull request before a reviewer finds out at merge.
Ask who else is changing this file before you start, too: `GET /api/v3/repos/<owner>/<repo>/overlaps?path=src/geocode.ts`, or the
MCP server's `overlaps` tool.

## Before you ask for review

githost computes what a change touches. Say in the description what a reviewer should look at,
from the facts rather than from memory:

- `GET /api/v3/repos/<owner>/<repo>/pulls/<n>`: `code_owners` names each owner area the change
  touches.
- `GET /api/v3/repos/<owner>/<repo>/rules/branches/<base>`: what merging into the base asks for.
- `GET /api/v3/repos/<owner>/<repo>/overlaps?ref=<branch>`: other work on the same files. When
  there may be more than one answer holds, it says so with `x-githost-truncated: true`.

## Related

- [Protection rules and roles](access.md#protect-a-branch)
- [CI](ci.md): required checks, and which ones githost ran itself.
- [Provenance](provenance.md): the sessions a pull request carries.
- [Issues and pull requests in the API](../api/pulls.md#issues-and-pull-requests-githubs-v3-shapes)
