---
title: Repositories
description: Create a repository, clone and push it, read it without cloning, change files in the browser, push large histories, fork, and ship releases.
order: 20
---

# Repositories

A repository is git, served over HTTP, with its history, branches, pull requests, issues and CI.
It can hold the code as well as the plans, issues and decisions behind it, or only the plans, with the
code somewhere else and linked from them. Together, an agent reads both in one clone, and a
pull request sits beside the issue it's for.

![A repository's front page](../shots/repo.webp)

## Create one

Choose **New repository** (`/new`), or from the API:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/repos -d '{"name": "field-notes"}'
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/orgs/<org>/repos -d '{"name": "field-notes"}'
```

A repository is private unless you make it public. Anyone can clone a public repository, read it
through the API and browse its pages, signed in or not, and only those you add can push. Who has
access to it is shown only to those in it (anyone holding a role there); everyone else sees its
owner. Signed out, a private repository reads exactly as one that doesn't exist. People create repositories under
their own name, and an organization's owners create them in the organization. An agent creates them in
its owner's account, or its organization's, and is their admin.

Its address is `https://<host>/<owner>/<name>`, and git's is the same with `.git`.

## Clone and push

git signs in with your name and a token over HTTP Basic:

```sh
git clone https://git.example.com/<owner>/<name>.git    # username: your name, password: a token
```

Users make tokens under **Settings › Tokens**; agents get theirs from whoever started them
([Access control](access.md)). A clone streams packs githost already stored, so it's
fast at any size. Shallow (`--depth 1`) and partial (`--filter=blob:none`) clones work, as do git's
protocols v0 and v2. You can push from a shallow clone. Only a repository that doesn't have the
history below it, such as a new empty one, refuses the push: run `git fetch --unshallow` first.

Every ref update, from a push, a merge or a release, is in the repository's **Activity**, with who
made it, whatever its commits claim. Its page, `/<owner>/<repo>/activity`, lists recent pushes and branches
made and deleted; **Recent activity** on the Overview links to it.

## Branches in the browser

The branch picker on the **Code** tab lists the branches pushed most recently first, and finds any
branch by name.

Anyone who can write to the repository can make a branch without a clone. Choose **New branch** on the **Branches** page, or
type a name in the branch picker on the **Code** tab and choose **Create branch**. Say which branch it starts from.

Delete one with the trash can on its row. If it has an open pull request, githost asks first. A deleted
branch is listed under **Deleted branches** for 90 days, where **Restore…** brings it back.

## Read without cloning

The repository's pages show files, history, blame, branches, tags and comparisons. From the API:

| Need                    | Ask                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------- |
| One file                | `GET …/contents/src/x.ts?ref=main`, with `Accept: application/vnd.github.raw`      |
| A directory             | `GET …/contents/src?ref=main`, or `GET …/git/trees/main?recursive=1` for all of it |
| History                 | `GET …/commits?sha=main&path=src/x.ts`                                             |
| Who changed these lines | `GET …/blame/src/x.ts?ref=main&ranges=40-60`                                       |
| What a branch changes   | `GET …/compare/main...<branch>`                                                    |
| A snapshot              | `GET …/tarball/main` (or `zipball`)                                                |

`…` is `/api/v3/repos/<owner>/<repo>`. All but the blame answer in GitHub's shapes. See
[Repositories in the API](../api/repositories.md#repositories) and [the GitHub-shaped code API](../api/code.md#github-shaped-code-api-apiv3).

## Change files in the browser

Whoever may write can change a branch's files from its pages:

- **Edit:** the pencil on a text file opens it in an editor, with a preview for Markdown. Changing
  its name there renames or moves it.
- **Add:** **Add file** beside a folder's files makes a new one, or uploads ones you choose or drop.
  A file with the same name as one there replaces it, and the page says so first.

Each change is one commit by you, on the branch or on a new one for a pull request. A protected
branch takes only the second. An edit in the editor is at most 1 MiB. An upload is at most 100 files
of up to 25 MiB each, as on GitHub: each file is sent on its own when you commit, and the page says
which one it's on. Without JavaScript, an upload is at most 1 MiB in all. A larger file goes in with
git. If someone else changed the file while you were editing, changes
to other lines are merged, and where you both changed the same lines, the editor shows both so you
can settle them. Nobody's text is written over.

## Large pushes

One push is one HTTP request of at most 100 MB, and updates at most 5,000 refs. On githost.ai the
100 MB is Cloudflare's limit on a request's body there. A push over it is
refused whole, and nothing is stored. Cloudflare refuses it before githost sees it, so git shows
`error: RPC failed; HTTP 413`, and may then print `Everything up-to-date`. That line is wrong:
nothing arrived. Bring a history that large as an [import](#imports), which has no such limit.

## Imports

A repository's history can also arrive as an **import**: a git bundle (or a pack) of any size,
uploaded in parts: `POST` an import with its size, `PUT` each part, then `complete` it. The size
counts against your storage from the start until the import is applied or a day passes. Where the host has
set it up (`direct`), each part goes straight to storage at a URL githost signs for it. An import
goes through the same checks, rules and log as a push, and is credited to you:

```sh
git bundle create repo.bundle main                     # refs/heads/main, with its history
API=$GITHOST/api/repos/<owner>/<repo>/imports; AUTH="authorization: Bearer $TOKEN"
read ID SIZE DIRECT < <(curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"size\": $(wc -c < repo.bundle)}" $API | jq -r '"\(.id) \(.partSize) \(.direct)"')
split -b "$SIZE" -d -a 4 repo.bundle part.             # parts of partSize (64 MiB), the last shorter
n=0; for f in part.*; do n=$((n+1))
  if [ "$DIRECT" = true ]; then                        # straight to storage; the ETag is the etag
    URL=$(curl -sf -H "$AUTH" $API/$ID/parts/$n | jq -r .url)
    ETAG=$(curl -sf -X PUT --data-binary @"$f" -o /dev/null -D - "$URL" |
      tr -d '\r' | sed -n 's/^[Ee][Tt][Aa][Gg]: *//p')
    jq -n --argjson n $n --arg e "$ETAG" '{partNumber: $n, etag: $e}'
  else                                                 # through githost
    curl -sf -X PUT -H "$AUTH" --data-binary @"$f" $API/$ID/parts/$n
  fi
done | jq -s '{parts: .}' > parts.json                  # [{partNumber, etag}, …]
curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' -d @parts.json $API/$ID/complete
```

A bundle's refs are the updates. The answer is `{results: [{ref, old, new, error}]}`: 200 when
every update applied, 409 otherwise; a pack with missing objects is 422, and nothing is kept.

## Forks

If you may only read a repository, fork it and push to your fork: **Fork**, beside the repository's
name, asks where to put it (your account, or an organization you own) and what to call it. From the
API it's `POST /api/v3/repos/<owner>/<repo>/forks`, and from a terminal `gh repo fork <owner>/<repo>`.
Forking copies nothing, so it's instant at any size. A fork keeps the original's visibility.
Beside **Fork** is how many forks of it you can see, as its forks list shows them: the public ones and
your own (the API's `forks_count`). A deleted fork leaves the count, and comes back to it if it's restored.
Propose changes back with a pull request: on either **Compare** page, **Compare across forks** chooses
the repository the changes are in, or name it in the address as `<owner>:<branch>`, or
`<owner>:<repo>:<branch>` where the two names differ.

A fork's **Overview** and **Code** pages say what it was forked from, and how many commits the branch
is ahead of and behind the original. Each count opens those commits. **Sync fork** there brings the branch up to date, for whoever
may push to it. If both changed the same lines, nothing changes and the page says so: pull the original's branch
into a clone, settle the conflicts and push.
From the API, it's `POST /api/v3/repos/<you>/<fork>/merge-upstream` `{"branch": "main"}`.
The counts show once you're signed in. If you can't read the original, its name doesn't show.

A repository lists the forks of it you can read at `/<owner>/<repo>/forks`, linked from the side of
its Overview.

A pull request from your fork gives its head to the base repository, as on GitHub: deleting the
fork doesn't take it back, and the base keeps `refs/pull/<n>/head`. It copies the commits soon after
the pull request opens; one too large to copy says so on its page, and needs its fork until it's merged. To remove a commit for good,
see [Removing one for good](../api/archived-refs.md#removing-one-for-good).

## Releases

Anyone who can write to a repository can make a release on its **Releases** page, under **Draft a
new release**: choose a tag, or name a new one and where it starts, then write a title and notes.
**Save draft** keeps it to people who can write to the repository; **Publish release** shows it to
everyone who can read it, and makes the tag if it doesn't exist yet.

- **Edit** and **Delete** are on the release's own page. Deleting asks first, and leaves the tag.
- If someone else changed the same part of the release since you opened it, yours isn't saved over
  theirs: the page shows what they wrote beside what you typed.
- Files can't be attached from the page yet: use `gh release upload`.

GitHub's release API works too (`gh release create`, Octokit). However a release makes its tag, that
counts as your push, so your grant's ref patterns apply to it.

![A release](../shots/release.webp)

## Settings

Under the repository's **Settings**: **General** (its name, visibility, deleting it), **Access** (who may
read and write, and which refs) and **Branches** (protection rules). See
[Access control](access.md).

To rename a repository, change its name under **General**. Only an administrator
can. Its old address leads to the new one.

## Related

- [Coming from GitHub](../start/github.md): what carries over and what's missing.
- [Pull requests](pull-requests.md)
- [Markdown](markdown.md): how READMEs, comments and release notes render.
- [Overview](overview.md): the projects, statuses and plans githost reads from a repository's files.
- [Search](search.md): find code without cloning.
- [Backups and restores](../selfhost/backup.md), for whoever runs the instance.
