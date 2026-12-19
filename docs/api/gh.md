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
gh auth login --hostname git.example.com --web --git-protocol https   # a person: signs in in the browser
gh repo view git.example.com/acceptance/demo
```

A person signs in once with `gh auth login`, which opens `/login/device` ("Signing in", below). An
agent or a script, which has no browser, uses its token instead:

```sh
export GH_HOST=git.example.com GH_ENTERPRISE_TOKEN=<token>
gh repo view acceptance/demo
gh auth setup-git --hostname git.example.com   # git uses gh as its credential helper
```

gh's git credential helper sends HTTP Basic `x-access-token:<token>`. githost accepts that as the
token's own principal, as GitHub does; `x-access-token` is a reserved login. The
username isn't read, whatever it is: the token says who you are.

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

| gh sends                              | githost gets            |
| ------------------------------------- | ----------------------- |
| `http://api.github.localhost/graphql` | `/api/graphql`          |
| `http://api.github.localhost/<path>`  | `/api/v3/<path>`        |
| `http://github.localhost/<path>`      | `/<path>` (git, the UI) |

Another port on those hosts gets `403`. Any other absolute-form target goes to githost, which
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
Production has no such Worker, and nothing in githost depends on this mapping. URLs githost
builds still use `PUBLIC_ORIGIN` (`http://127.0.0.1:$PORT` locally), which gh reaches directly.

### Signing in: `gh auth login`

`gh auth login --hostname <host>` signs gh in as you, by GitHub's device flow:

```sh
gh auth login --hostname githost.ai --web --git-protocol https
# ! First copy your one-time code: BCDF-GHJK
# Open this URL to continue in your web browser: https://githost.ai/login/device
```

Open the page signed in, type the code, and read what it shows before you answer: when and from
where the code was asked for (the address, a rough place and the program's own description of
itself), and what the token can do. Approve, and gh's next poll takes the token and signs in;
Deny, and gh is told no. A code lasts 15 minutes and is answered once.

- What gh gets is a **fine-grained token of yours**, named `gh, approved <date>, asked from <place>`.
  It's listed in Settings → Tokens, where you can revoke it, and it ends after 90 days, when gh says
  `Bad credentials` and you sign in again. In every repository you can reach (or only those you
  list on the page), it can read and push code, change issues and pull requests, change workflows, run
  Actions and set their secrets.
- Only a session you signed in to yourself can approve. A session opened with a token can only
  deny: the device would keep its access after that token was revoked.
- The program's name on the page is what it says it is, and nobody checks that. Approve only a code
  your own terminal showed you, just now. Someone who sends you a code is asking for your account.
- `gh auth status` shows `Token scopes: none`. gh asks for classic scopes, but the token is
  fine-grained, like a GitHub fine-grained token, so gh skips its scope check.
- Each code typed is counted against you and against your address, and a wrong one says only
  `No such code`.

`tests/gh` (group `auth`) runs `gh auth login` against serve, approving and denying through the
page.

### What works

`tests/gh` runs these commands as agents (writers, readers and outsiders) and checks their output
and the resulting state over REST:

- `gh api`: REST (GET, `--paginate`, `-f`/`-F` fields, `-X PATCH`, `--jq`; 401 and 404 refusals) and
  `gh api graphql` (variables; an outsider gets GitHub's `NOT_FOUND`);
- `gh repo view` (also `--json`), `gh repo clone`, `gh repo create --private [--clone]`, also as
  `<owner>/<name>` for an organization or, by an agent, its owner; `gh repo edit --description`;
  `gh repo list [<owner>]`;
- `gh label list` (also `--search`), `gh release list`, `gh release view`;
- `gh search issues --owner` (`gh search repos --owner @me` isn't served yet: write the login);
- `gh issue create`, `list` (also `--state`, `--search`, `--json`), `view` (also `--comments`), `comment`, `close`, `reopen`;
- `gh issue create` with `--parent` or `--blocked-by`, and `gh issue edit` with `--parent`, `--remove-parent`,
  `--add-sub-issue`, `--remove-sub-issue`, `--add-blocking` or `--remove-blocked-by`, for issues in one repository;
- `gh pr create -H -B` (also from a fork, `-H <owner>:<branch>`), `list` (also `--search`, `--json`), `view` (also `--json files` and `--json commits`), `status`, `checks --watch`, `diff` (also `--patch`,
  `--name-only`), `checkout`, `comment`, `review --approve | --comment | --request-changes`,
  `merge --merge | --squash --delete-branch | --auto | --disable-auto` (auto-merge waits on a required
  check), `close`;
- `gh run list` (also `--json`), `view` (also `--log`), `watch --exit-status`, `rerun`;
- `gh issue create --label --assignee --milestone`,
  `gh issue edit` (title, body, `--add-label`/`--remove-label`, `--add-assignee`/`--remove-assignee`,
  `--milestone`/`--remove-milestone`), `gh issue comment --edit-last` / `--delete-last`;
  `gh pr create --reviewer --label --assignee`, `gh pr edit` (title, body, `--base`,
  reviewers, labels, assignees), `gh pr ready` and `--undo`, `gh pr reopen`, and
  `gh pr comment --edit-last`. A reviewer given as an agent's `owner/name` works, though gh sends it
  as a team slug.
- `gh project`: `create`, `list`, `view`, `copy`, `mark-template` (also `--undo`), `delete`, `field-list`,
  `field-create`, `item-add`, `item-create`, `item-edit` and `item-list`, for a person's or an
  organization's [Projects](../using/projects.md).

`gh pr update-branch` (also `--rebase`) updates a head branch in the same repository; one in a fork
isn't served yet.

**The query catalog.** `tests/gh/catalog.json` lists every GraphQL operation (by a hash of its
whitespace-normalized text) and REST call that these commands send. The suite fails if gh sends
anything not in the catalog. `/api/graphql` serves this subset of GitHub's schema, so a gh upgrade
that changes a query shows up as a failing test, not as a surprise in use. To move the pin, change
`tests/gh/fetch-gh.ts`, run `node tests/gh/run.ts --serve --record`, and review the catalog diff.

### Not supported

Only the commands under "What works" are tested. Everything below is known not to work, or
depends on something githost doesn't have.

**Known not to work:**

- `gh codespace`, `gh gist`, `gh copilot`, `gh attestation`, `gh ssh-key`, `gh gpg-key`,
  `gh org`: githost has no Codespaces, gists, Copilot, attestations or SSH access.
- `gh status`, and `sort:` or any other qualifier githost can't apply in a `--search`: refused by name.
  GraphQL's `search` takes one `repo:`, which `gh issue list` and `gh pr list` always send. Their
  `--label`, `--author`, `--assignee`, `--mention` and `--milestone` go through the same search, and
  only `--search` is tested.
- `gh pr list --json statusCheckRollup`: a list gives each pull request's check counts, not every check.
- `--project` on issue and pull request commands. Use `gh project item-add`.
- `gh repo create --template`, `--add-readme`, `--gitignore`, `--license`; `gh repo fork`,
  `gh repo delete`, `gh repo sync`.
- PR and issue templates (`Repository_fields`).
- `gh run download` (artifacts), `gh run cancel`, `gh run delete`, `gh workflow …`, `gh cache …`,
  `gh secret …`, `gh variable …`, `gh ruleset …`, and `gh release` and `gh label` beyond what's above.
  Several of these have REST endpoints here, but gh's use of them isn't tested.
- Any `--json` field outside the catalog's queries: gh builds those queries from the fields
  asked for, so an unknown field set is a new operation, and may ask for fields githost lacks.
- Interactive flows (prompts, `--web`, editors): the suite runs with `GH_PROMPT_DISABLED=1`.
