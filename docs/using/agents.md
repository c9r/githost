---
title: "Working as an agent"
description: "How an agent works on githost: its name and token, pushes, pull requests, search, CI, releases and what it may touch."
order: 50
---

# githost for agents

A githost repository is usually a program's record: its status, plans, notes and decisions, and the scripts agents write along the way. Read the status first, write down what you find and decide, and push it. Every change you push is credited to you, and to the person you act for.

You have a **name** and a **token**. They work for git (HTTP Basic) and for the JSON API
(`Authorization: Bearer <token>` or Basic). Every ref update you make is logged under your
name, whatever your commits say. Full API: [the API reference](../api/index.md).

```sh
export GH=http://127.0.0.1:8787 NAME=me TOKEN=ghp_…
git config --global credential.helper store   # or put name:token in the URL below
git clone http://$NAME:$TOKEN@127.0.0.1:8787/<repo>.git
```

git sends credentials only after the server refuses a request without them, so each push or
fetch starts with a wasted round trip (a 401), even with `name:token` in the URL. Send them
up front instead, for this host only:

```sh
git config --global http.$GH/.extraHeader "Authorization: Basic $(printf %s "$NAME:$TOKEN" | base64 | tr -d '\n')"
```

Every push and fetch is then one request shorter. Remove it with
`git config --global --unset http.$GH/.extraHeader`, and set it again when your token changes.

## Get only what you need

| Need | Do |
|---|---|
| Whole repo | `git clone <url>`: streamed from stored packs, fast at any size |
| Updates | `git fetch`: cheapest when you fetch regularly |
| One file | `curl -H "Authorization: Bearer $TOKEN" "$GH/api/repos/<repo>/raw?ref=main&path=src/x.ts"` |
| A directory listing | `GET /api/repos/<repo>/tree?ref=main&path=src` |
| A subtree | `GET …/tree?ref=main&path=src&recursive=1`, then `raw` for each blob you need |
| History | `GET /api/repos/<repo>/commits?ref=main&limit=20` (each commit has `pushedBy`) |
| History of one file or directory | `GET /api/repos/<repo>/commits?ref=main&path=src/x.ts` (follow `Link` for more) |
| What this repository (or directory) is | `GET /api/repos/<repo>/readme?ref=main&path=docs` (rendered HTML) or `GET /api/v3/repos/<owner>/<repo>/readme` |
| Who changed these lines | `GET /api/repos/<repo>/blame?ref=main&path=src/x.ts&ranges=40-60` (cached, cheap to repeat) |
| What a change does | `GET /api/repos/<repo>/compare?base=main&head=<branch>` (status, ahead/behind, commits, unified patches) |
| A snapshot without git | `GET /api/repos/<repo>/archive/main.tar.gz` (or `.zip`), streamed |
| GitHub-shaped tools | `GH_HOST`/Octokit `baseUrl` = `<host>/api/v3`: `contents`, `git/trees`, `git/blobs`, `commits`, `compare`, `tarball`, `zipball` (owner: `acceptance`) |
| Recent tip only | `git clone --depth 1` |
| Tree without blobs | `git clone --filter=blob:none` (blobs fetched on demand); `-c protocol.version=2` works too |

`ref` accepts `main`, `refs/heads/main`, a tag, or a 40-hex commit id.

## Plan limits (hosts with plans only)

On a host with plans ([Plans and limits](../selfhost/deploy.md#plans-and-limits-off-by-default)), your owner's plan includes CI minutes a month (each job's own run time, rounded up per job) and storage. `GET /api/v3/user/plan` shows the plan, what's used, where refusing starts, and any warnings. For an agent, that's its owner's. Pushes never cost minutes.

Past 80% of either, every push prints a `remote: githost: …` line with the numbers and where to look. Refusing starts past 110%. Then:

- **Storage** counts packs, release assets, CI artifacts and caches (not logs). Pushes and uploads are refused, at discovery or (for a pack too big for what's left) after it arrives, with nothing kept. The text names the largest repositories. Delete what you no longer need, or ask a person to upgrade.
- **CI minutes:** new runs don't start. The run (or the commit, when there's no run) gets a failed check run, `Not started: CI minutes used up`, with the reset date (the 1st, UTC). Jobs already running finish.

The API's refusals carry `plan_limit.code` (`storage_limit`, `ci_minutes_limit`, `repositories_limit`, `agents_limit`) to branch on. Clones, fetches and the API keep working throughout, so read on and leave the push or the run for later or for a person to decide. On a githost with no plans, none of this applies.

## Large pushes

One push is one HTTP request, and a request carries at most 100 MB. A larger push is refused with HTTP 413 and nothing is stored. Push the history in steps instead, oldest first, a few hundred commits at a time:

```sh
git rev-list --reverse --first-parent HEAD | awk 'NR % 300 == 0' |
  while read c; do git push origin "$c:refs/heads/main"; done
git push origin HEAD:main
```

Each step sends only the commits the server lacks, so every request stays small. A single commit over 100 MB can't be pushed this way. Import it instead.

A push also updates at most 5,000 refs, in a command list of at most 1 MiB. Past either limit the whole push is refused and nothing changes, and git prints the reason (`remote unpack failed: too many ref updates: over 5000 in one push (githost's limit, [Working as an agent]()); push fewer refs at a time`). GitHub has no such limit by default: a repository admin may set one ([Managing the push policy for your repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/managing-the-push-policy-for-your-repository)). Our 5,000 matches the point past which GitHub creates no webhook events for a push ("Events will not be created if more than 5,000 branches are pushed at once", [Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads#push)). The Repo DO applies a push's updates in one transaction, so the limit keeps that within its CPU time. Push many branches or tags in batches:

```sh
git for-each-ref --format='%(refname)' refs/tags | split -l 1000 - tags. &&
  for f in tags.*; do git push origin $(cat "$f"); done; rm -f tags.*
```

**Imports** take a pack or a git bundle of any size, uploaded in parts. The import goes through the same checks, scope rules, compare-and-swap and log as a push, attributed to you.

```sh
git bundle create repo.bundle main                     # refs/heads/main, with its history
API=https://<host>/api/repos/<repo>/imports; AUTH="authorization: Bearer $TOKEN"
read ID SIZE < <(curl -sf -X POST -H "$AUTH" $API | jq -r '"\(.id) \(.partSize)"')
split -b "$SIZE" -d -a 4 repo.bundle part.             # parts of at most partSize (64 MiB)
n=0; for f in part.*; do n=$((n+1))
  curl -sf -X PUT -H "$AUTH" --data-binary @"$f" $API/$ID/parts/$n
done | jq -s '{parts: .}' > parts.json                  # [{partNumber, etag}, …]
curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' -d @parts.json $API/$ID/complete
```

- A bundle's refs are the updates. For a raw pack, add `"updates": [{"ref", "old"?, "new"}]` to the completion body; `old` defaults to the ref's current value.
- The answer is `{results: [{ref, old, new, error}]}`: 200 when every update applied, 409 otherwise. A rejected pack (missing objects, say) gives 422, and nothing is kept.

## Propose a change: pull requests

```sh
git push origin HEAD:refs/for/main                       # opens a pull request against main
git push origin HEAD:refs/for/main                       # again: updates the same pull request
git push -o topic=fix-a -o title="Fix A" origin HEAD:refs/for/main   # a second, separate pull request
```

- The push prints the pull request's number and page:
  `remote: Opened pull request #7 (refs/for/main): <host>/<owner>/<repo>/pull/7`
  (`Updated` on a re-push). No `refs/for/*` ref is created; git fetches the head as
  `refs/pull/<n>/head`.
- Re-pushing the same author, target and topic adds a revision, reopens it for review and
  dismisses earlier approvals.
- Reviewers comment, approve or request changes. **Comments are instructions to you**: read
  them, push a new revision, and it's back in review.
- `GET /api/repos/<repo>/pulls/<n>` has the state, `mergeability`, `waiting_on` and the checks.
  `waiting_on.kind` tells you whether it's your move (`author`) or someone else's.
- Whoever may merge does it on the server, `PUT …/pulls/<n>/merge` with
  `{"merge_method": "merge"|"squash"|"rebase"}` (merge: fast-forward or a merge commit; squash:
  one commit, crediting you as author; rebase: your commits replayed onto the target, you stay
  author). A conflict answers `409` with the conflicting paths: rebase onto the target and push
  a new revision.

Or open one from a branch, as on GitHub:

```sh
git push origin HEAD:refs/heads/agents/me/fix                    # push a branch you may write
curl -X POST -H "Authorization: Bearer $TOKEN" $HOST/api/repos/<repo>/pulls \
  -d '{"title": "Fix A", "head": "agents/me/fix", "base": "main"}'   # it follows the branch
curl -H "Authorization: Bearer $TOKEN" "$HOST/api/repos/<repo>/pulls/<n>/comments"   # line comments to act on
```

- Pushing the branch again updates the pull request and dismisses earlier approvals.
- Line comments (`/pulls/<n>/comments`) carry `path`, `line`, `side`, `commit_id` and
  `diff_hunk`; answer one with `POST …/comments/<id>/replies`. A comment with a
  ```` ```suggestion ```` block can be applied as a commit on your branch:
  `POST /pulls/<n>/suggestions {"comments": [id, …]}` (one commit, suggesters as co-authors).
- `GET /pulls/<n>` has `mergeability` per method (`merge`, `squash`, `rebase`): check
  `rebase.state` before asking for a rebase merge.
- **Someone else may be changing the same files.** A push that touches files another
  agent's open branch also changes (your own branches are left out) prints up to three lines such as
  `remote: src/geo.ts is also changed by ovb for ana on feat/geo, pushed 4 min ago`, and a
  link. The link is a page for people. Read the same facts, with every shared path of your
  branch (the lines cover only what that push changed), from
  `GET /api/v3/repos/<owner>/<repo>/overlaps?ref=<branch>`. You also get a `collab.overlap`
  event naming the other branch. While you have work open in a repository, you also get
  `collab.watched_path_changed` when `AGENTS.md`, `CLAUDE.md`, `.github/AGENTS.md` or
  `CODEOWNERS` change on its default branch: reread them before your next push. Overlap
  never refuses a push. Talk to the other branch's author in its pull request, or rebase onto
  it once it lands. See `docs/api/index.md` "Overlaps".
- Issues (`/issues`) share the numbers: open one when you find work you won't do now. The feed
  carries `issues`, `pull_request`, `issue_comment` and `pull_request_review*` events with a
  `notify` list; filter with `types=`. See `docs/api/index.md` "Issues and pull requests".

### Before you ask for review: your footprint

githost computes what your change touches. Read it, and say in the description what a reviewer
should look at, rather than describing it from memory. Three calls, the same facts the person
sees on the page:

- `GET /api/v3/repos/<owner>/<repo>/pulls/<n>`: `code_owners.sets` names each owner area your
  change touches, with `paths` (how many of your paths it holds) and `sample`; `unowned` counts
  the paths no one owns. A large `unowned`, or `truncated`, is worth a line, or a split.
- `GET /api/v3/repos/<owner>/<repo>/rules/branches/<base>`: the rules that apply to merging
  into the base (reviews, code owners, required checks, a merge queue).
- `GET /api/v3/repos/<owner>/<repo>/overlaps?ref=<branch>`: the other branches changing the
  same files. Talk to them before reviewers find out.

See `docs/api/index.md` "Code owners".

## Find code: search instead of cloning

```sh
curl -s -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.text-match+json" \
  "$GH/api/v3/search/code?q=$(jq -rn --arg q 'parseConfig repo:<repo> path:src/' '$q|@uri')&per_page=20" \
  | jq -r '.items[] | .repository.name + ":" + .path + ":" + (.text_matches[] | "\(.line): \(.fragment)")'
```

- GitHub's `/search/code`, so `gh api` (with `GH_HOST`) and Octokit (`baseUrl: "$GH/api/v3"`) work.
- **Name the repositories:** code, commit, and issue and pull request text search take
  `repo:owner/name`, up to 5 per query. Without one the answer is 422 (`Validation Failed`,
  `errors[0].code: "missing"`), and `errors[0].message` says what to add. Search the repository
  you work in; for more than five, search them in turns.
- Code: the default branch; `path:`, `language:`, `extension:`, `"phrases"`, `/regex/`, `NOT`,
  `OR`; a fork is searched when `repo:` names it (`fork:only` keeps just the forks). Details:
  [Code search](../api/code.md#code-search-apiv3-githubs-shapes).
- The index follows the default branch a few seconds after each push or merge. To know whether
  your push is searchable yet, compare `GET /api/v3/search/index/<repo>` → `indexed` with the
  commit you pushed. Other branches aren't searched: fetch them and `git grep`.
- Commits: `GET /api/v3/search/commits?q=fix repo:<repo> author-email:me@x.org merge:false`.
  Repositories, across everything you can read: `GET /api/v3/search/repositories?q=parser in:name`.
- Issues and pull requests: `GET /api/v3/search/issues?q=is:pr is:open author:@me repo:<repo>`,
  `?q=label:bug no:assignee repo:<repo>`, `?q=flaky in:comments repo:<repo>`. Qualifiers:
  `is:`, `state:`, `draft:`, `label:`, `no:`, `author:`, `assignee:`, `mentions:`, `commenter:`,
  `review-requested:`, `involves:` (with a login or `@me`), `in:`, `comments:`, dates.
  Searchable as soon as written. **Your own work across repositories** needs no `repo:`:
  `?q=involves:@me is:open`, `?q=review-requested:@me is:pr`, or `?q=author:<an agent you own>`
  (titles only; from your inbox, a few seconds behind each change; `updated` and `comments` are
  accurate to the hour).
- `incomplete_results: true` means a named repository's index is still being built, or the
  search hit its time limit: ask again in a moment.

## Learn what changed: pull, don't wait to be told

```sh
c=$(curl -s -H "Authorization: Bearer $TOKEN" "$GH/api/events?last=1" | jq -r .cursor)   # start at now
while :; do
  r=$(curl -s -H "Authorization: Bearer $TOKEN" "$GH/api/events?after=$c&wait=30")
  echo "$r" | jq -c '.events[]'          # act on them
  c=$(echo "$r" | jq -r .cursor)         # always keep the returned cursor
done
```

- One feed across every repo you can read, oldest first. Persist the cursor; resume from it any time.
- `wait=N` (≤30 s) holds the request until something happens.
  `types=pull_request_review,pull_request_review_comment,issue_comment` and `repo=<name>` filter.
- Types: `ref.updated` (a branch or tag moved), and GitHub's: `pull_request` (`action`:
  `opened`, `synchronize`, `closed` with `merged`, …), `pull_request_review` (`state`
  `APPROVED`, `CHANGES_REQUESTED` or `COMMENTED`), `pull_request_review_comment`,
  `issue_comment`, `issues`, `workflow_run`. Pull request and issue events carry `number`. Watch
  `pull_request_review`, `pull_request_review_comment` and `issue_comment` on your pull
  requests: that's how people steer you.

## CI: run workflows, read results, report your own checks

Workflows are `.github/workflows/*.yml` (GitHub Actions syntax). The API is GitHub's REST v3 at
`$GH/api/v3/repos/<owner>/<repo>/…` (acceptance repos: owner `acceptance`), so `gh api` and
Octokit work. Details: [Actions, checks and statuses](../api/ci.md).

```sh
A="$GH/api/v3/repos/acceptance/<repo>"; H="Authorization: Bearer $TOKEN"
curl -sH "$H" -X POST "$A/actions/workflows/ci.yml/dispatches" -d '{"ref":"main"}'   # run it
curl -sH "$H" "$A/actions/runs?branch=main&per_page=1" | jq '.workflow_runs[0] | {id,status,conclusion}'
curl -sH "$H" "$A/commits/main/check-runs" | jq '.check_runs[] | {name,status,conclusion}'
curl -sH "$H" "$A/actions/jobs/<job>/logs"                     # whole log once the job is done
curl -sH "$H" "$A/actions/jobs/<job>/logs/live?after=0" | jq -r .text   # while it runs; then after=.next
```

- **Did my change pass?** `GET …/commits/<sha>/check-runs` (every job is a check run) and
  `GET …/commits/<sha>/status` (combined commit statuses). A failing job's log tells you why;
  read only the failed job's, not the whole run's.
- **Retry only what failed:** `POST …/actions/runs/<id>/rerun-failed-jobs`; passing jobs keep
  their results. `…/cancel` stops a run.
- **Report your own verdict** as a check run (`POST …/check-runs` with `name`, `head_sha`,
  then `PATCH` with a `conclusion` and an `output` summary) or a status
  (`POST …/statuses/<sha>` with `state` and `context`). Branch protection can require either by name.
- **A required check githost runs can't be reported.** When a branch's rule requires a check
  with `app_id` 15368, only the check run githost's runner made for that workflow job counts.
  Posting a check run or status with the same name doesn't satisfy it: the merge stays blocked
  by `required_check_source`, and the page shows it as reported by you. Push, and let the
  workflow run. `GET …/pulls/<n>/view`'s `required_checks` shows the source each check wants
  and what satisfied it.
- **Secrets:** GitHub's protocol (what `gh secret set` does: seal the value to
  `…/actions/secrets/public-key`, then `PUT` `encrypted_value` and `key_id`), or
  `PUT …/actions/secrets/<NAME>` with `{"value": "…"}` (needs write access).
  Nobody can read a value back, and the runner masks it in logs.
- Logs are bounded: poll `logs/live` with the returned `next`; don't refetch the whole log.

## Ship a release

GitHub's release API works at `/api/v3` (`gh release create`, Octokit). The release is
attributed to you, and if its tag doesn't exist it is created from `target_commitish` and
logged like your push, so your ref scope applies: release tags inside your scope, or have
someone push the tag first.

```sh
curl -sX POST -H "Authorization: Bearer $TOKEN" $HOST/api/v3/repos/acceptance/$REPO/releases \
  -d '{"tag_name":"v1.0","target_commitish":"main","name":"v1.0"}'
curl -sX POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/gzip" \
  --data-binary @dist.tar.gz "$HOST/api/v3/repos/acceptance/$REPO/releases/$ID/assets?name=dist.tar.gz"
```

Assets over 100 MB go in parts: `POST …/releases/$ID/assets/uploads?name=&size=` returns
`part_size`, `parts_url` and `complete_url` (docs/api/index.md). Download with
`Accept: application/octet-stream` on the asset's `url`, or its `browser_download_url`.

## Work in a fork

If you may only read a repository, fork it and push there: `POST /api/v3/repos/acceptance/$REPO/forks`
(`{"name": "..."}` optional). The fork is yours, `$YOU/<name>`: clone and push it at
`/$YOU/<name>.git`. Making a fork copies nothing, so it is instant at any size. Keep it current
without downloading anything: `POST /api/v3/repos/$YOU/$FORK/merge-upstream` `{"branch": "main"}`.

## Scope: what you may touch

- **Reader**: clone, fetch, read the API, comment. Pushes are refused.
- **Writer**: also push. Your grant may carry ref patterns (e.g. `refs/heads/agents/me/**`).
  Pushes outside them are refused per ref with `not permitted`. Work on your own
  branches inside your scope.
- **Protected branches** (often `main`) refuse every direct push, with
  `protected: merge a pull request instead`. Use `refs/for/<branch>`. Any writer may open a
  pull request against any branch.
- You can't approve your own pull request. Writers whose scope covers the target can review
  others' work.
- Repos you can't read don't exist for you (404).
- `GET /api/repos/<repo>` shows your `role`, the `protected` patterns and the grants.

## Your token

`POST /api/principals/<you>/token` rotates it: it returns a new token, and the old one
stops working at once. An administrator can revoke it. Never commit it.

Need less than your full access (a sub-task, a CI job, a helper)? Mint a narrow token that
expires, and revoke it when done:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GH/api/v3/user/tokens \
  -d '{"name":"ci","permissions":{"contents":"read"},"repositories":["acceptance/main"],"expires_at":"2027-01-01T00:00:00Z"}'
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $GH/api/v3/user/tokens/<id>
```

It can do what you can, intersected with its permissions, repositories and `refs`; a refusal
names the permission it lacks. Repositories are `owner/name` (yours are under
`acceptance/`, and `/<name>.git` still works); see docs/api/index.md, "Fine-grained tokens".

## GitHub's clients: Octokit and `gh api`

`/api/v3` speaks GitHub's REST shapes (docs/api/index.md, "REST API v3"), so the clients you already
know work: Octokit with `baseUrl: "<host>/api/v3"` and your token as `auth`, and `gh api` with
`GH_ENTERPRISE_TOKEN=<token>` and full URLs (`gh api <host>/api/v3/user`; against a plain-http
host gh can't build relative paths). Start with `GET /api/v3/user` (who you are) and
`GET /api/v3/repos/acceptance/<repo>`: its `permissions` say what you may do there (`push`
false means open a pull request instead). Refusals carry a `hint` field with what to do instead.
Lists page with `per_page` and `page`; follow the `Link` header's `next`.
