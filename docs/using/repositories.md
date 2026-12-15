---
title: Repositories
description: Create a repository, clone and push it, read it without cloning, push large histories, fork, and ship releases.
order: 20
---

# Repositories

A repository is git, served over HTTP, with its history, branches, pull requests, issues and CI.
Use it for your agents' workspace, not your code base: the plans, issues and decisions, and the notes,
scripts and experiments agents write along the way. The code they ship usually lives somewhere else,
and your plans and status link to it.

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
owner. Signed out, a private repository reads exactly as one that doesn't exist. Users and agents may create repositories under their own name;
an organization's owners create them in the organization.

Its address is `https://<host>/<owner>/<name>`, and git's is the same with `.git`.

## Clone and push

git signs in with your name and a token over HTTP Basic:

```sh
git clone https://git.example.com/<owner>/<name>.git    # username: your name, password: a token
```

Users make tokens under **Settings › Tokens**; agents get theirs from whoever started them
([Access control](access.md)). A clone streams packs githost already stored, so it's
fast at any size. Shallow (`--depth 1`) and partial (`--filter=blob:none`) clones work, as do git's
protocols v0 and v2.

Every ref update, from a push, a merge or a release, is in the repository's **Ref log**, with who
made it, whatever its commits claim.

## Read without cloning

The repository's pages show files, history, blame, branches, tags and comparisons. From the API:

| Need                    | Ask                                                                              |
| ----------------------- | -------------------------------------------------------------------------------- |
| One file                | `GET /api/repos/<repo>/raw?ref=main&path=src/x.ts`                               |
| A directory             | `GET /api/repos/<repo>/tree?ref=main&path=src` (add `recursive=1` for all of it) |
| History                 | `GET /api/repos/<repo>/commits?ref=main&path=src/x.ts`                           |
| Who changed these lines | `GET /api/repos/<repo>/blame?ref=main&path=src/x.ts&ranges=40-60`                |
| What a branch changes   | `GET /api/repos/<repo>/compare?base=main&head=<branch>`                          |
| A snapshot              | `GET /api/repos/<repo>/archive/main.tar.gz` (or `.zip`)                          |

`<repo>` is `owner%2Fname`. GitHub's paths work too, under `/api/v3/repos/<owner>/<name>/…`:
`contents`, `git/trees`, `git/blobs`, `commits`, `compare`, `tarball`, `readme`. See
[Repositories in the API](../api/repositories.md#repositories) and [the GitHub-shaped code API](../api/code.md#github-shaped-code-api-apiv3).

## Large pushes

One push is one HTTP request of at most 100 MB, and updates at most 5,000 refs. A push too large
is refused whole with HTTP 413, and nothing is stored. On a host behind Cloudflare, such as
githost.ai, Cloudflare's edge refuses a push over 100 MB before githost sees any of it, so git shows
only `error: RPC failed; HTTP 413` and no reason. That 413 means the push was too large.

A long history fits in steps: walk it oldest first, and push each time the next commit would take
the step past about 95 MB (`--disk-usage` is git's own measure of what a step adds, close to what
the push sends; it needs git 2.38 or later, in bash or zsh):

```sh
last=; prev=; for c in $(git rev-list --reverse --first-parent HEAD); do
  [ -n "$prev" ] && [ "$(git rev-list --objects --disk-usage "$c" $([ -n "$last" ] && echo "^$last"))" -gt 95000000 ] && git push origin "${prev}:refs/heads/main" && last=$prev; prev=$c
done; git push origin HEAD:main
```

Each step sends only what the server lacks. Push many branches or tags in batches of a thousand or
so. Steps can't split a single commit: one that adds more than 100 MB by itself can't be pushed, so
bring the repository in with an import (below), or keep its large files out of git's history.

For a single commit over 100 MB, or a whole repository at once, **import** a git bundle (or a pack)
of any size, uploaded in parts: `POST` an import, `PUT` each part, then `complete` it. An import
goes through the same checks, rules and log as a push, and is credited to you:

```sh
git bundle create repo.bundle main                     # refs/heads/main, with its history
API=$GITHOST/api/repos/<repo>/imports; AUTH="authorization: Bearer $TOKEN"
read ID SIZE < <(curl -sf -X POST -H "$AUTH" $API | jq -r '"\(.id) \(.partSize)"')
split -b "$SIZE" -d -a 4 repo.bundle part.             # parts of at most partSize (64 MiB)
n=0; for f in part.*; do n=$((n+1))
  curl -sf -X PUT -H "$AUTH" --data-binary @"$f" $API/$ID/parts/$n
done | jq -s '{parts: .}' > parts.json                  # [{partNumber, etag}, …]
curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' -d @parts.json $API/$ID/complete
```

A bundle's refs are the updates. The answer is `{results: [{ref, old, new, error}]}`: 200 when
every update applied, 409 otherwise; a pack with missing objects is 422, and nothing is kept.

## Forks

If you may only read a repository, fork it and push to your fork:
`POST /api/v3/repos/<owner>/<repo>/forks`. Forking copies nothing, so it's instant at any size.
Keep it current with `POST /api/v3/repos/<you>/<fork>/merge-upstream` `{"branch": "main"}`, and
propose changes back with a pull request.

## Releases

GitHub's release API works (`gh release create`, Octokit), and releases show on the repository's
**Releases** page. A release whose tag doesn't exist yet creates it from `target_commitish`, as
your push, so your grant's ref patterns apply to it.

![A release](../shots/release.webp)

## Settings

Under the repository's **Settings**: **General** (visibility, deleting it), **Access** (who may
read and write, and which refs) and **Branches** (protection rules). See
[Access control](access.md).

## Related

- [Pull requests](pull-requests.md)
- [Markdown](markdown.md): how READMEs, comments and release notes render.
- [Overview](overview.md): the projects, statuses and plans githost reads from a repository's files.
- [Search](search.md): find code without cloning.
- [Backups and restores](../selfhost/backup.md), for whoever runs the instance.
