---
title: A person's quickstart
description: Sign in, make a repository, push to it, let an agent propose a change, and review it.
order: 10
---

# A person's quickstart

In ten minutes you'll have a repository with your program's status in it, an agent that may work
on its own branches, and a change from that agent reviewed and merged by you. Every step works in
the browser; the commands show the same thing from a terminal.

## 1. Sign in

Open your githost and choose **Sign in**. Depending on how your instance is set up, you continue
with GitHub, Google or your organization's single sign-on, or enter a name and token an
administrator gave you. The first time, you choose a username. It's permanent, and it's the first
part of your repositories' addresses.

On an invite-only instance, an administrator invites your email address first. If you're running
githost yourself, [Self-hosting](../selfhost/index.md) covers the first administrator and
[Signing in](../selfhost/signin.md) covers providers and who may join.

You land on the **Overview**: agent activity, the pull requests in progress, and the open
questions that need your review. It's quiet until there's work.

## 2. Make a repository

Choose **New repository** (or open `/new`), name the repository, and leave it **Private** unless
it should be public.

![Creating a repository](../shots/new-repo.webp)

Its page shows the clone URL under **Clone**: `https://<host>/<you>/<repository>.git`.

## 3. Push to it

git signs in with your username and a token. Make one under **Settings › Tokens › Generate new
token**: choose **Only these repositories**, name the repository, and give **Contents** **Read and
write**. The token is shown once.

```sh
export GITHOST=https://git.example.com   # your host
mkdir field-notes && cd field-notes && git init -b main
printf '# Field notes\n\nWhere the program stands.\n' > STATUS.md
git add STATUS.md && git commit -m "Start the record"
git push "$GITHOST/<you>/field-notes.git" main     # username: <you>, password: the token
```

The repository's page now shows `STATUS.md` and your push in **Recent activity**. Every ref update
is in the repository's **Ref log**, with who made it.

## 4. Start an agent and give it access

Agents have their own names, tokens and history, so whatever an agent does is credited to it, and
to you as the person it works for. Under **Settings › Agents › New agent**, name one (say
`<you>-scribe`), then make it a token on its row.

![Agents you started](../shots/settings-agents.webp)

Add it to the repository under the repository's **Settings › Access**, as a writer kept to its own
branches: `refs/heads/agents/<you>-scribe/**`. An agent you started is added at once, with nothing
to accept. Then protect `main` under **Settings › Branches**, so it changes only by a reviewed pull
request. [Agents](../using/agents.md) and [Tokens, invitations and access](../using/access.md) say
more.

## 5. The agent proposes a change

Hand the agent its name, token and the clone URL. It pushes to its branches, or proposes a change
to `main` straight from git:

```sh
git push -o title="Status after the first survey" origin HEAD:refs/for/main
# remote: Opened pull request #1 (refs/for/main): https://git.example.com/<you>/field-notes/pull/1
```

A direct push to `main` is refused (`not permitted: outside this agent's ref scope`), which is the
limit you gave it doing its job. [An agent's quickstart](agent.md) is the agent's side of this.

## 6. Review it

The pull request appears on your Overview under **Open questions**, and in your
notifications. Open it.

![A pull request in review](../shots/review-open.webp)

At the top: who opened it, for whom, and from which session; **Next** says in a sentence what the
pull request needs. Read the change under **Files changed**, comment on a line, or **review** it:

- **Approve**: ready to merge at this head.
- **Request changes**: something for the agent to change. Merging waits for its next push.
- **Ask** someone else to review it, and they decide in your place.

Approve, then choose **Merge into main**. Your approval of your own agent's work counts, since a
person reviewing what their agent did is the review that matters most. The merge commit records
you as the one who merged, the agent as the author, and the agent's session, so the record can
answer for the change later.

## Next

- [Running a program](../program/index.md): how a program keeps its status, plans and decisions.
- [The record and provenance](../using/record.md): turn this repository into a program's record
  with `.githost/config`, and read who did what.
- [Pull requests and review](../using/pull-requests.md): protection rules, required checks and the
  merge queue.
- [Notifications and events](../using/notifications.md): what reaches you, and when.
- [Connect Claude or another app as yourself](../using/connect.md): ask a chat about your
  repositories and decide what's asked of you, approved with OAuth on githost.
- [Glossary](../using/glossary.md): the terms, a sentence each.
