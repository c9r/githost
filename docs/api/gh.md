---
title: GitHub CLI
description: "Pointing gh at githost: its two transport paths, what works, and what doesn't."
order: 6
---

# GitHub CLI

The real GitHub CLI works against githost: an unmodified, pinned `gh` release, as an agent with
its token. `tests/gh` (in `pnpm gate:quick`) runs it against `pnpm serve:system`.

**Pinned version: gh 2.107.0.** `node tests/gh/fetch-gh.ts` downloads it from GitHub's release
downloads, checks its SHA-256, and prints the binary's path. It is cached in `$GITHOST_GH_CACHE`,
else `$XDG_CACHE_HOME/githost-gh`, else `~/.cache/githost-gh`, and never committed.

| asset                           | sha256                                                             |
| ------------------------------- | ------------------------------------------------------------------ |
| `gh_2.107.0_macOS_arm64.zip`    | `91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe` |
| `gh_2.107.0_macOS_amd64.zip`    | `fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be` |
| `gh_2.107.0_linux_arm64.tar.gz` | `2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f` |
| `gh_2.107.0_linux_amd64.tar.gz` | `3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270` |

### Two transport paths

**Production (https):** gh treats any host other than github.com as GitHub Enterprise Server.
It sends REST to `https://<host>/api/v3/…` and GraphQL to `https://<host>/api/graphql`. The Worker
serves both paths itself.

```sh
export GH_HOST=git.example.com GH_ENTERPRISE_TOKEN=<token>
gh repo view acceptance/demo
gh auth setup-git --hostname git.example.com   # git uses gh as its credential helper
```

gh's git credential helper sends HTTP Basic `x-access-token:<token>`. githost accepts that as the
token's own principal, as GitHub does; `x-access-token` is a reserved login. Basic
`<name>:<token>` still has to name the token's own principal.

**Local (`pnpm serve:system`, plain http):** gh has no setting for an http enterprise host.
Its one http exception is the host name `github.localhost`, which it maps to
`http://api.github.localhost/<path>` (REST, without `/api/v3`) and
`http://api.github.localhost/graphql`, with git at `http://github.localhost/<owner>/<repo>.git`.
So point gh's proxy at the serve port:

```sh
export GH_HOST=github.localhost GH_TOKEN=<token>   # gh counts github.localhost as github.com: GH_TOKEN
export GH_ENTERPRISE_TOKEN=<token>                 # for the URLs githost builds (Link pages, jobs_url): http://127.0.0.1:$PORT
export HTTP_PROXY=http://127.0.0.1:$PORT HTTPS_PROXY=http://127.0.0.1:$PORT NO_PROXY=
export GH_TELEMETRY=false                          # see "Telemetry" below
export GH_NO_UPDATE_NOTIFIER=1 GH_PROMPT_DISABLED=1 # no update check (it asks api.github.com); no prompts
# gh's git credential helper serves only https hosts, and `gh repo clone` clears any other helper
# for the host. git still asks GIT_ASKPASS (before giving up), which gh leaves alone:
printf '#!/bin/sh\ncase "$1" in Username*) echo "%s";; *) echo "%s";; esac\n' "$NAME" "$TOKEN" > ~/.githost-askpass
chmod 700 ~/.githost-askpass && export GIT_ASKPASS=~/.githost-askpass
gh repo clone acceptance/demo
```

Go and git proxy `*.localhost` names (only `localhost` itself and loopback addresses bypass a
proxy). Serve's `$PORT` is workerd itself, which takes those absolute-form requests with the URL
whole, and routes exactly these two host names to a small Worker of serve's own
(`scripts/gh-local.ts`, never deployed), which rewrites them onto the production paths:

| gh sends                              | the gateway gets        |
| ------------------------------------- | ----------------------- |
| `http://api.github.localhost/graphql` | `/api/graphql`          |
| `http://api.github.localhost/<path>`  | `/api/v3/<path>`        |
| `http://github.localhost/<path>`      | `/<path>` (git, the UI) |

Another port on those hosts gets `403`. Any other absolute-form target goes to the gateway, which
answers it as itself and forwards nothing, and workerd refuses `CONNECT`: serve is not an open proxy.
gh follows the URLs githost builds (pagination `Link`s, a run's `jobs_url`). Locally these are
`PUBLIC_ORIGIN` (`http://127.0.0.1:$PORT`). Go doesn't proxy loopback addresses, so gh reaches them
directly, and treats them as an enterprise host, sending `GH_ENTERPRISE_TOKEN`. Hence both tokens.
In production they are on `GH_HOST` itself.

**Telemetry.** gh 2.107 sends usage telemetry to `https://cafe.github.com` for github.com-type
hosts, which includes `github.localhost`. It doesn't for enterprise hosts, nor whenever
`GH_ENTERPRISE_TOKEN` is set. Turn it off when you point gh at githost: `GH_TELEMETRY=false`,
`DO_NOT_TRACK=1`, or `gh config set telemetry disabled`. If it isn't off, it goes through
`HTTPS_PROXY` as `CONNECT cafe.github.com:443`, which serve refuses. `tests/gh` sets
`GH_TELEMETRY=false` and `GH_ENTERPRISE_TOKEN`, and fails if gh, or git under it, tries to reach
anything but the host.
Production has no such Worker, and nothing in the gateway depends on this mapping. URLs the gateway
builds still use `PUBLIC_ORIGIN` (`http://127.0.0.1:$PORT` locally), which gh reaches directly.

### What works

`tests/gh` runs these commands as agents (writers, readers and outsiders) and checks their output
and the resulting state over REST:

- `gh api`: REST (GET, `--paginate`, `-f`/`-F` fields, `-X PATCH`, `--jq`; 401 and 404 refusals) and
  `gh api graphql` (variables; an outsider gets GitHub's `NOT_FOUND`);
- `gh repo view` (also `--json`), `gh repo clone`, `gh repo create --private [--clone]`;
- `gh issue create`, `list` (also `--state`, `--json`), `view` (also `--comments`), `comment`, `close`, `reopen`;
- `gh pr create -H -B` (also from a fork, `-H <owner>:<branch>`), `list` (also `--json`), `view`, `checks --watch`, `diff` (also `--patch`,
  `--name-only`), `checkout`, `comment`, `review --approve | --comment | --request-changes`,
  `merge --merge | --squash --delete-branch | --auto | --disable-auto` (auto-merge waits on a required
  check), `close`;
- `gh run list` (also `--json`), `view` (also `--log`), `watch --exit-status`, `rerun`.

On the split system (`--system`), also: `gh issue create --label --assignee --milestone`,
`gh issue edit` (title, body, `--add-label`/`--remove-label`, `--add-assignee`/`--remove-assignee`,
`--milestone`/`--remove-milestone`), `gh issue comment --edit-last` / `--delete-last`;
`gh pr create --reviewer --label --assignee`, `gh pr edit` (title, body, an unchanged `--base`,
reviewers, labels, assignees), `gh pr ready` and `--undo`, `gh pr reopen`, and
`gh pr comment --edit-last`. A reviewer given as an agent's `owner/name` works, though gh sends it
as a team slug. main's gateway doesn't serve these; the suite reports them PENDING there.
`gh pr update-branch` isn't served on either.

**The query catalog.** `tests/gh/catalog.json` lists every GraphQL operation (by a hash of its
whitespace-normalized text) and REST call that these commands send. The suite fails if gh sends
anything not in the catalog. `/api/graphql` serves this subset of GitHub's schema, so a gh upgrade
that changes a query shows up as a failing test, not as a surprise in use. To move the pin, change
`tests/gh/fetch-gh.ts`, run `node tests/gh/run.ts --serve --record`, and review the catalog diff.

### Not supported

Only the commands under "What works" are tested. Everything below is known not to work, or
depends on something githost doesn't have.

**Known not to work:**

- `gh codespace`, `gh gist`, `gh project`, `gh copilot`, `gh attestation`, `gh ssh-key`, `gh gpg-key`,
  `gh org`: githost has no Codespaces, gists, Projects, Copilot, attestations or SSH access.
- `gh search …` and `gh status`: GitHub's search GraphQL (`search(type: …)`) isn't served.
  `gh issue list` / `gh pr list` with `--search`, `--label`, `--author`, `--assignee`,
  `--mention` or `--milestone` go through the same search (`IssueSearch`, `PullRequestSearch`).
- Metadata on create or edit: `--label`, `--assignee`, `--reviewer`, `--milestone`, `--project`
  (`RepoMetadata`, `ReplaceActorsForAssignable`, `RequestReviewsByLogin`, `UpdateProjectV2Items`),
  and `gh issue edit` / `gh pr edit` in general.
- `gh repo create --template`, `--add-readme`, `--gitignore`, `--license`; `gh repo fork`,
  `gh repo edit`, `gh repo delete`, `gh repo list`, `gh repo sync`.
- `gh pr ready`, `gh pr reopen`, and PR and issue templates (`Repository_fields`).
- `gh run download` (artifacts), `gh run cancel`, `gh run delete`, `gh workflow …`, `gh cache …`,
  `gh secret …`, `gh variable …`, `gh ruleset …`, `gh release …`, `gh label …`.
  Several of these have REST endpoints here, but gh's use of them isn't tested.
- `gh auth login` / `gh auth status`: untested. Use `GH_TOKEN` (and `GH_ENTERPRISE_TOKEN`) instead.
- Any `--json` field outside the catalog's queries: gh builds those queries from the fields
  asked for, so an unknown field set is a new operation, and may ask for fields githost lacks.
- Interactive flows (prompts, `--web`, editors): the suite runs with `GH_PROMPT_DISABLED=1`.
