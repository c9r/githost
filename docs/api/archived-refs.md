---
title: Kept tips
description: "Every tip a force push or a deletion replaces is kept for 90 days. How to find one and put it back."
order: 23
---

# Kept tips

A force push or a branch deletion never loses work on githost. Whenever a ref update replaces a
tip that isn't an ancestor of the new one, or deletes the ref, githost keeps the old tip for
**90 days**. This happens on every branch and tag, protected or not, whoever made the update. A
fast-forward keeps nothing, since the old tip is still in the new one's history.

Someone who can push the branch now can put a kept tip back, for 90 days.

## Where they are

Each kept tip is a ref under `refs/archive/`. The name is the ref without `refs/`, followed by
when it was replaced, in UTC, and the number of the update that replaced it:

```
refs/archive/heads/main/20261214T120000Z-41
refs/archive/tags/v1.2/20261214T093015Z-38
```

Kept tips stay out of the way. `git ls-remote`, clone and fetch don't advertise them, and the
branch and ref lists leave them out. Their commits are still there, though: a new clone can contain
them, though nothing in it points at them, and anyone who can read the repository can fetch one by SHA.
**A force push alone doesn't take a secret out.** See [Removing one for good](#removing-one-for-good). Nobody can push to `refs/archive/`: githost refuses it with
a hint to use the restore below.

## Listing a ref's kept tips

```sh
curl -H "Authorization: Bearer $TOKEN" \
  "https://githost.example/api/v3/repos/acme/web/archived-refs?ref=refs/heads/main"
```

```json
[
  {
    "name": "refs/archive/heads/main/20261214T120000Z",
    "ref": "refs/heads/main",
    "sha": "4f2a…",
    "archived_at": "2026-12-14T12:00:00.000Z",
    "expires_at": "2027-03-14T12:00:00.000Z",
    "reason": "force_push",
    "archived_by": { "login": "ada-agent", "type": "Bot", "agent_owner": { "login": "ada", "type": "User" }, "…": "…" }
  }
]
```

`reason` says what replaced the tip: `force_push` (any update that wasn't a fast-forward),
`deletion`, or `restore`. `archived_by` is who made that update, in GitHub's user shape. Both come
from the repository's ref log, and are null if the log no longer has the update.

The list is newest first. Without `ref`, it shows every kept tip in the repository. It takes
`per_page` (30, at most 100), and a `Link: rel="next"` header leads to more.

**Only someone who can write there sees the list** (`contents:write` for a fine-grained token),
public repository or not. Rewriting is how people take something back, and the list would point at
it. Everyone else gets 403, or 401 signed out.

### Deleted branches

`GET …/archived-refs?deleted=1` lists the refs deleted within the last 90 days that are still
gone, newest deletion first, each with the tip its deletion kept. A ref deleted twice shows once,
with its latest deletion. Follow the `Link: rel="next"` header for more. A page can be short and
still have a next one.

### From the ref log

`GET /api/v3/repos/:owner/:repo/activity?ref=refs/heads/main` reads one ref's history, newest first. An
update that replaced a tip githost still keeps is `force_push`, with the old tip as `before`: find
that tip in the list above to put it back.

## Putting one back

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" \
  "https://githost.example/api/v3/repos/acme/web/archived-refs/restore" \
  -d '{"archive": "refs/archive/heads/main/20261214T120000Z-41"}'
```

This puts the tip back at the ref it was on. Add `"ref": "refs/heads/rescued"` to restore it to
a new branch instead. A `ref` that already exists, other than the tip's own, is refused (422). The answer is `{"ref", "sha"}`.

A restore is a ref update like a push:

- **Who may.** Anyone who may push that ref now: write access, a token whose permissions and refs
  include it, and the branch's protection rule. A reader gets 403. A writer limited to some paths may
  restore only to a new ref.
- **What it replaces is kept too.** If the branch has moved on since, its current tip becomes a
  kept tip in turn. A restore can always be undone the same way.
- **Protected branches.** Restoring over the tip of a branch whose rule refuses force pushes is a
  force push, so it's refused (403). Restore to a new branch and open a pull request, or ask
  someone the rule lets bypass it.
- **It's recorded.** The repository's ref log shows the update with reason `restore` (or
  `bypass`, when it went past a protection rule), and who made it.

A name that isn't a kept tip, or has expired, is 404.

## Removing one for good

**If they hold a secret, change it first, where it was issued.** Anyone may have fetched it already, and
nothing here reaches their copy. Then take it out of the repository, without waiting 90 days: new clones
contain the old commits until then.

**Next, force the secret off every branch and tag that has it.** Each one keeps its own commits, and its
own kept tip.

Then an administrator of the repository can remove the kept tips:

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" \
  "https://githost.example/api/v3/repos/acme/web/archived-refs?archive=refs/archive/heads/main/20261214T120000Z-41"
```

`?all=1` removes every kept tip in the repository instead. The answer is 202 with
`{"removed": 1}`: how many were removed. It can't be undone.

On the web, it's **Remove…** beside the tip in the repository's Activity. A forced push or a deletion
prints that page's address, until when the old commits are kept, and, if they held a secret, to
change it first and then remove them for good, with a link here.

- **The tip leaves the list at once,** and nobody can restore it. With `?all=1` they all go a
  moment later.
- **Its commits are served until storage is rewritten without them.** That starts at once and
  runs in the background, longer on a large repository. Until it finishes, new
  clones can contain it, and anyone who can read the repository can fetch it by SHA. Afterwards nothing serves it: not git, the
  API or the web. To have a commit stop being served at once, remove the commit itself
  ([Removing a commit](#removing-a-commit)); removing kept tips, or an administrator's expiry of
  them, only lets go of them.
- **A commit stays if something else still reaches it:** another branch or tag, another kept tip
  (each force push keeps its own), or a pull request. The name of each kept tip is in the list
  above, so check it for others.
- **A commit made through the API on top of it** keeps it too, for up to 7 days, when no branch was
  ever moved there. [Removing the commit](#removing-a-commit) lets go of it.
- **A pull request keeps its commits for good:** its head, its base and its merge, closed and merged
  ones too. Forcing an open one's branch moves its head. To make a closed or merged one let go,
  [remove the commit](#removing-a-commit) itself.
- **Some pages still show the old SHA:** a pull request's earlier revisions, and the CI runs of the
  commit. It opens nothing once the commit is gone. The ref log and Activity leave it out for anyone
  who can't write.
- **Clones and forks keep their copies.** Removing the commits doesn't reach them, and one can bring
  them back: by a push here, or by a pull request from the fork, whose commits this repository copies
  by itself.

### Who removed what

`GET …/archived-refs/removed` lists the removals, newest first, for anyone who can write there:

```json
[
  {
    "id": 3,
    "ref": "refs/heads/main",
    "archived_at": "2026-12-14T12:00:00.000Z",
    "removed": 1,
    "removed_at": "2026-12-15T09:30:00.000Z",
    "removed_by": { "login": "ada", "type": "User", "…": "…" }
  }
]
```

It never says what the SHA was. `ref` and `archived_at` are null when `?all=1` removed them, and
`removed` says how many went. `removed_by` is null when a site administrator did it. This record is
kept for as long as the repository is.

## Removing a commit

When you know the commit that holds a secret, an administrator of the repository can remove that
commit, and githost lets go of everything that keeps it: every kept tip, closed or merged pull
request, and object made through the API that reaches it. What only a person can decide about (a
branch, a tag, an open pull request, the merge queue, an open merge decision, a draft release) is never
let go of: it's named, for you to clear first. **Change the secret first,** as above.

On the web, it's **Remove a commit…** on the repository's Activity (`/<owner>/<repo>/activity`), which
walks through the same steps. Through the API:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -d '{"commit": "4d6c1b0e2f…"}' \
  "https://githost.example/api/v3/repos/acme/web/archived-refs/removals"
```

The commit is named by its full id. The answer is 202 with the removal, `{"id": 7, "state":
"looking"}`. Read it with `GET …/archived-refs/removals/7` while githost looks at the repository's
history, a few seconds to a few minutes on a large one. One removal is under way at a time in a
repository: another is 409 until it's shown, ready or over.

- **`shown`: something is in the way.** `look.in_the_way` names each branch or tag (`ref`), open
  pull request (`number`), or merge queue entry, open merge decision or draft release (`kind`) whose
  history holds it. Nothing has changed. Force the commit off those, close the pull request, and
  ask again. A history githost can't read all of says so (`look.broken_total`), rather than guess.
- **`ready`: nothing is in the way.** `lets_go` says what confirming lets go of: `total`, and each one
  named (the kept tip's `archive` name, the pull request's `number`, the made object's `type`).
  `look.copies` names files it brought in that are also elsewhere under another commit, by path:
  removing this commit doesn't remove those copies.

```json
{
  "id": 7,
  "state": "ready",
  "commit": "4d6c1b0e2f…",
  "look": { "in_the_way": [], "files_total": 3, "copies_total": 0, "copies": [], "…": "…" },
  "lets_go": {
    "total": 2,
    "named": [
      { "kind": "archived-ref", "archive": "refs/archive/heads/main/20261214T120000Z-41", "…": "…" },
      { "kind": "pull", "number": 12, "sha": "…" }
    ]
  }
}
```

Then confirm it, `POST …/archived-refs/removals/7/confirm`. It can't be undone, and it's recorded
with who confirmed it. githost lets go of what holds the commit, in rounds, looking at the whole
repository again each time:

- **A kept tip** is removed for good, as above, and recorded in `GET …/archived-refs/removed`.
- **A closed or merged pull request** keeps none of its commits. Its conversation stays, but its
  files, commits and diff answer 410 Gone, its review comments lose their diff excerpts, and it
  can't be reopened.
- **A review comment** anywhere made on a commit that descends from the removed one loses its diff
  excerpt too (`comments_cleared`). One whose commit can't be read is left as it is and counted
  (`comments_unchecked`), and so, on a repository with more commented commits than one removal
  clears (100,000), is each commit past those, as one comment, so the count is then the least
  there may be. A comment made on a commit that doesn't descend
  from it keeps its excerpt, even where that excerpt shows lines the removed commit brought in (a
  diff against a base that has them): edit or delete such a comment yourself.
- If a round finds something in the way after all (a branch pushed meanwhile, say), it stops,
  `stopped`, with the `reason`. What it let go of before stays let go of.

The removal then reads `clearing`, then `removing` while storage is rewritten without it, and finally
`gone`: githost found it in none of the repository's stored packs. From then on nothing serves it
by its SHA: not git, the API or the web.

Not wiped everywhere, though: clones made before keep it, and so does a fork that still shares the
storage it was in. A commit a fork got from the repository it was forked from is in that
repository's storage: remove it there.

## After 90 days

A kept tip expires 90 days after it was replaced. githost then lets it go. After that, the
next cleanup of the repository's storage can remove the objects only that tip reached.

The objects a kept tip reaches count toward the repository's storage while it's kept. They stay
even if nothing else refers to them, which is the point.
