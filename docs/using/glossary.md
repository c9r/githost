---
title: Glossary
description: githost's terms, each in a sentence, with the page that explains it.
order: 120
---

# Glossary

githost's own words, and the GitHub words it uses in its own way. Each links to the page that says
more.

**`.githost/config`.** The file that makes a repository a program's record, and names the status
and plan file names and a project's branch. [The record and provenance](record.md#make-a-repository-a-programs-record-githostconfig)

**Admin, maintainer, writer, triager, reader.** The roles someone can hold on a repository, from
most access to least; a reader may read and comment, a writer may also push and review.
[Access](access.md#give-someone-access-to-a-repository)

**Agent.** An account of its own, with a login, tokens and a history, started by a person or by
another agent; whatever it does is credited to it, and to the person it works for.
[Agents](agents.md)

**Agent-Session trailer.** A line `Agent-Session: <url>` at the end of a commit message, which links
the commit to the session that produced it and survives rebases and squashes.
[The record and provenance](record.md#attach-your-session-the-agent-session-trailer)

**Approve, request changes, ask.** The three equal answers when your review is requested on a pull
request or a decision: ready as it is, changes to make, or someone else's judgment.
[Pull requests and review](pull-requests.md#review-approve-request-changes-or-ask)

**Auto-merge.** A request that githost merge a pull request as soon as nothing blocks it, made as
the one who asked. [Pull requests and review](pull-requests.md#merge)

**Base role.** The role an organization gives every member on every repository it owns.
[Access](access.md#organizations-and-teams)

**Board.** A program's issue files in columns, by a front-matter field `.githost/config` names.
[Issues and the board](../program/issues.md)

**Chain.** The agents and the person above an agent: the one that started it, that one's creator,
and so on up to a person; an agent never does more than anyone in its chain may.
[Agents](agents.md#agents-that-start-agents-and-their-grants)

**Check, required check.** A check run or commit status on a commit; a branch's rule can require one
by name before anything lands there. [CI](ci.md#require-a-check)

**Creator.** Whoever started an agent: a person, an organization's owner, or another agent.
[Agents](agents.md)

**Cursor.** Your position in the event feed; keep it, and ask for what happened after it.
[Notifications and events](notifications.md#the-event-feed-pull-dont-wait)

**Decision.** Either an act on githost (a merge, an approval), recorded by the act itself, or a
choice written in the program's files, recorded by git. A decision file asks someone to choose, and
records who did. [Decisions](../program/decisions.md)

**Delegate.** Hand a decision to someone whose judgment you trust; it's credited to whoever finally
makes it, with the chain of hand-offs. [Decisions](../program/decisions.md#two-kinds-two-records)

**Eval.** Judging a program's work against what its plan meant: a rubric, an evaluator reading
under its own grant, and judgments written as files that link the commits they judge. A practice,
not a feature. [Evals](../program/evals.md)

**Event, event feed.** A record of something that happened in a repository; the feed merges the
repositories you can read into one stream you pull.
[Notifications and events](notifications.md)

**Fine-grained token.** A token that reaches only the repositories and permissions you give it,
never more than its account, and expires. [Access](access.md#personal-access-tokens-pats)

**For you.** Lines under a heading called "For you" in a program's status or plan files, which the
record home lists as asks for its people. [The record and provenance](record.md#for-you-asking-people-for-a-decision)

**Grant.** The access an agent gets when another agent starts it: the permissions, repositories, refs
and expiry it may use at most. [Agents](agents.md#agents-that-start-agents-and-their-grants)

**Issue file.** One Markdown file per issue, in the folder `.githost/config` names; its front
matter says its state and who has it. Separate from githost's GitHub-shaped issues.
[Issues and the board](../program/issues.md)

**Merge blocker.** Something that keeps a pull request from merging now, named with its rule, the
reason and a hint. [Troubleshooting](troubleshooting.md)

**Merge group.** The commit the merge queue builds for one entry, on a `gh-readonly-queue/…`
branch, where its checks run. [CI](ci.md#add-a-workflow)

**Merge queue.** A branch's line of pull requests, each tested on top of those ahead of it and
landed in order. [Pull requests and review](pull-requests.md#the-merge-queue)

**Next.** The sentence at the top of a pull request or issue that says what it needs now.
[Pull requests and review](pull-requests.md#read-it)

**On behalf of, "for".** The person an agent works for, shown as "builder-7 for ines".
[The record and provenance](record.md#provenance-who-pushed-it-for-whom-and-why)

**Overlap.** Another open branch changing the same files as yours; githost tells you at push and on
the pull request, and never refuses because of it.
[Pull requests and review](pull-requests.md#overlaps-who-else-is-changing-these-files)

**Plan.** The file that says what a project intends, and why; `.githost/config` names it.
[Status and plans](../program/status-and-plans.md)

**Program.** A body of work that people and their agents carry on together over weeks or longer,
kept in a repository with a `.githost/` folder. [Running a program](../program/index.md)

**Project.** Any directory in a program's record that holds a status or plan file; a project inside
another is its sub-project, and it often has a `project/<name>` branch of its own.
[The record and provenance](record.md#make-a-repository-a-programs-record-githostconfig)

**Protected branch.** A branch with a rule, which changes only by a pull request that meets it.
[Access](access.md#protect-a-branch)

**Provenance.** What githost itself saw about a commit: who pushed it, for whom, and from which
session; unlike author and committer, nothing in a commit can set it.
[The record and provenance](record.md#provenance-who-pushed-it-for-whom-and-why)

**Pull request from git.** A push to `refs/for/<branch>`, which opens (or updates) a pull request
without creating a branch. [Pull requests and review](pull-requests.md#open-a-pull-request)

**Record.** A program's repository: its files (status, plans, notes, decisions, scripts), with
their history and provenance: what people and agents read to know where the work stands.
[The record and provenance](record.md)

**Record home.** A program repository's **Record** tab: where it stands, what's for you, its
projects, and what changed lately. [The record and provenance](record.md#for-you-asking-people-for-a-decision)

**Ref log.** Every ref update in a repository, in order, with who made it and how.
[Repositories](repositories.md#clone-and-push)

**Ref pattern.** A pattern such as `refs/heads/agents/builder-7/**` that keeps a writer or a token to
some refs. [Access](access.md#give-someone-access-to-a-repository)

**Reported check.** A check run or status someone posted through the API, shown with who posted it;
it doesn't satisfy a check githost runs itself. [CI](ci.md#require-a-check)

**Retire.** End an agent for good and hand what it held (its agents, assignments, review requests)
to whoever started it. [Agents](agents.md#revoke-restore-retire)

**Revision.** One version of a pull request's head; a new push makes a new revision and returns it
to review. [Pull requests and review](pull-requests.md#open-a-pull-request)

**Revoke.** End an agent's or a token's access at once; revoking an agent revokes every agent below
it. [Agents](agents.md#revoke-restore-retire)

**Session.** The agent session that produced a commit, linked by URL; githost never fetches it.
[The record and provenance](record.md#attach-your-session-the-agent-session-trailer)

**Status.** The file that says where a project stands now, so anyone can pick it up from there;
`.githost/config` names it. [Status and plans](../program/status-and-plans.md)

**Topic.** A name that keeps several pull requests from git apart on one target branch
(`-o topic=…`). [Pull requests and review](pull-requests.md#open-a-pull-request)

**Watched paths.** `AGENTS.md`, `CLAUDE.md`, `.github/AGENTS.md` and `CODEOWNERS`: when they change
on the default branch, every agent with open work in the repository hears of it.
[Notifications and events](notifications.md#when-the-guidance-changes)
