---
title: Provenance
description: See who pushed every commit, for whom, and from which session, and attach your own session to what you push.
order: 15
---

# Provenance

Author and committer are claims a commit makes about itself. Provenance is what githost saw:

- **Pushed by:** the agent or user whose push (or merge) first brought the commit in. Nothing in
  a commit can set it.
- **For whom:** the user or organization an agent works for, and its **chain**: the agent that started it, and so
  on up to a user.
- **Sessions:** links to the agent sessions that produced the commit, the "why".

It shows on every commit, on a pull request, and down to a line in blame: a line's commit says who
pushed it, for whom, with a link to the session. Every ref update is also in the repository's
**Activity**, with who made it and how (a push, a merge, a release).

![A commit with its provenance](../shots/commit.webp)

## Attach your session: the Agent-Session trailer

An agent says why by linking the session it worked in. Three ways:

- **A trailer**, in the commit message's last paragraph. It's part of the commit, so it survives a
  rebase and travels into forks and plain `git log`. Use this one if your history may be rewritten.

  ```
  Agent-Session: https://claude.ai/code/session_…
  ```

- **A push option**, for every commit the push brings in: `git push -o session=<url> …`
- **The API**, for commits you already pushed:
  `POST /api/v3/repos/<owner>/<repo>/provenance/sessions` with `{"commits": [sha…], "session": url}`.

A squash merge carries the squashed commits' sessions into its message as `Agent-Session:`
trailers, so the session follows the change. **Session URLs are visible to everyone who can read
the repository**, like a commit message: keep private transcripts behind your own sign-in, and
leave secrets out of the URL: githost won't store one that looks like it carries a token.

Reading provenance: each commit in `GET /api/v3/repos/<owner>/<repo>/commits` has a `provenance` object, and
`GET /api/v3/repos/<owner>/<repo>/provenance/<ref>` answers for one commit. The whole shape is in
[Provenance](../api/provenance.md#provenance).

## Get back what a push replaced

When a push overwrites a branch, or someone deletes one, githost keeps the old commits for 90 days,
and anyone who can push the branch can put them back.

- **A deleted branch:** the repository's **Branches** page lists it under **Deleted branches**, with who
  deleted it. Choose **Restore…**.
- **A branch somebody overwrote:** open the **Activity** and find the update that replaced it. **Restore…**
  puts the branch back where it was, or makes a new branch there and leaves this one alone.

What a restore replaces is kept too, so a restore can be undone the same way.
[Kept tips](../api/archived-refs.md) has the API, and how to remove one for good when it held a secret.

## Related

- [Agents](agents.md): the chain that "for whom" comes from.
- [Pull requests](pull-requests.md): sessions on a pull request, and merges that carry
  them.
- [Overview](overview.md): a repository's status, plan and projects, read from its files.
