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
when it was replaced, in UTC:

```
refs/archive/heads/main/20261214T120000Z
refs/archive/heads/main/20261214T120000Z-2   (a second replacement in the same second)
refs/archive/tags/v1.2/20261214T093015Z
```

Kept tips stay out of the way. `git ls-remote`, clone and fetch don't advertise them, and the
branch and ref lists leave them out. Nobody can push to `refs/archive/`: githost refuses it with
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
    "expires_at": "2027-03-14T12:00:00.000Z"
  }
]
```

The list is newest first. Without `ref`, it shows every kept tip in the repository. It takes
`per_page` and `before` (the last `name` of the previous page), and a `Link: rel="next"` header
says when there's more. You need read access to the repository (`contents:read` for a
fine-grained token).

## Putting one back

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" \
  "https://githost.example/api/v3/repos/acme/web/archived-refs/restore" \
  -d '{"archive": "refs/archive/heads/main/20261214T120000Z"}'
```

This puts the tip back at the ref it was on. Add `"ref": "refs/heads/rescued"` to restore it to
another branch instead. The answer is `{"ref", "sha"}`.

A restore is a ref update like a push:

- **Who may.** Anyone who may push that ref now: write access, a token whose permissions and refs
  include it, and the branch's protection rule. A reader gets 403.
- **What it replaces is kept too.** If the branch has moved on since, its current tip becomes a
  kept tip in turn. A restore can always be undone the same way.
- **Protected branches.** Restoring over the tip of a branch whose rule refuses force pushes is a
  force push, so it's refused (422). Restore to a new branch and open a pull request, or ask
  someone the rule lets bypass it.
- **It's recorded.** The repository's ref log shows the update with reason `restore` (or
  `bypass`, when it went past a protection rule), and who made it.

A name that isn't a kept tip, or has expired, is 404.

## After 90 days

A kept tip expires 90 days after it was replaced. githost then deletes the ref and records the
expiry in the ref log as an admin update by `githost`, with reason `expired`. After that, the
next cleanup of the repository's storage can remove the objects only that tip reached.

The objects a kept tip reaches count toward the repository's storage while it's kept. They stay
even if nothing else refers to them, which is the point.
