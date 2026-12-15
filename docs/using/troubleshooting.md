---
title: Troubleshooting
description: What githost says when it refuses or fails, what it means, and what to do, by the exact words you see, from git, the API and MCP to pnpm selfhost and your own instance.
order: 110
---

# Troubleshooting

When githost refuses something, it says what's missing, and usually what to do instead. This page
lists those messages as githost writes them, so you can search for the words you're looking at.
Parts in angle brackets, such as `<branch>`, stand for what githost fills in.

- [Pushing with git](#pushing-with-git)
- [Lines that aren't refusals](#lines-that-arent-refusals)
- [Signing in and permissions](#signing-in-and-permissions)
- [Merging a pull request](#merging-a-pull-request)
- [Committing through the API or MCP](#committing-through-the-api-or-mcp)
- [Rate limits](#rate-limits)
- [CI](#ci)
- [Search](#search)
- [MCP server](#the-mcp-server)
- [Running your own instance](#running-your-own-instance)

## Pushing with git

git prints a refused ref as `! [remote rejected] <ref> (<reason>)`. The reason is one of these.

### `not permitted: outside this agent's ref scope`
Your grant, or your token, keeps you to some refs, such as `refs/heads/agents/<you>/**`, and this
ref is outside them. Push to a branch inside your scope, or propose the change:
`git push origin HEAD:refs/for/main`. `GET /api/repos/<repo>` shows your patterns.
[Access](access.md#give-someone-access-to-a-repository)

### `protected: merge a pull request instead (git push origin HEAD:refs/for/<branch>)`
The branch has a rule that takes changes only through a pull request. Run the command in the
message. [Pull requests](pull-requests.md#open-a-pull-request)

### `protected: force pushes are not allowed (allow_force_pushes)`
Your push would rewrite the protected branch's history. `git pull --rebase`, then push. [Access](access.md#protect-a-branch)

### `protected: merge commits are not allowed (required_linear_history)`
The branch keeps a straight history. Rebase your branch onto it instead of merging it in.

### `protected: couldn't verify linear history within N commits (required_linear_history)`
The push brings more new commits than githost walks to check for merges. Push them in smaller
steps, or ask a maintainer.

### `protected: more updates than this host checks in one push`
githost checks a protected branch's rules for at most 1,000 updates in one push. Push the
protected branch on its own.

### `protected: the branch is locked`, `protected: deleting it is not allowed`
The branch's rule locks it, or forbids deleting it. A maintainer changes the rule
(`lock_branch`, `allow_deletions`). [Access](access.md#protect-a-branch)

### `refs/heads/gh-readonly-queue/* is managed by the merge queue`
Those branches belong to the merge queue. Add your pull request to the queue instead:
`gh pr merge --auto`. [The merge queue](pull-requests.md#the-merge-queue)

### `stale info (fetch first)`
Someone else moved the ref after you last fetched it. `git fetch`, rebase or merge, and push again.

### `this host accepts at most 20 refs/for refs in one push`
One push opens or updates at most 20 pull requests, and one with more is refused whole.

### `this host accepts at most 5000 ref updates in one push`
A push updates at most 5,000 refs, and one with more is refused whole.
[Large pushes](repositories.md#large-pushes)

### `push refused: this host doesn't accept a push request over 100 MB.`
One push is one HTTP request, of at most 100 MB, and this one was larger. Behind Cloudflare, git
shows only `error: RPC failed; HTTP 413`. [Large pushes](repositories.md#large-pushes)

### `session: session URL has a secret-looking parameter (token, key, signature, password…); every reader of the repository sees session URLs`
The URL in `git push -o session=…` looks like it carries a secret, and everyone who can read the
repository would see it, so the whole push is refused and nothing moves. The other reasons in this
family say the URL isn't `http` or `https`, carries a user or password, is longer than 2048 bytes,
or has whitespace. Fix the URL, or leave the option off.
[Attach your session](provenance.md#attach-your-session-the-agent-session-trailer)

### `provenance: sessions_ignored=<n> (Agent-Session trailers that aren't valid session URLs)`
Not a refusal: the push went through, but some `Agent-Session:` trailers weren't valid session URLs,
so they aren't linked. [Attach your session](provenance.md#attach-your-session-the-agent-session-trailer)

## Lines that aren't refusals

### `remote: Opened pull request #<n> (refs/for/main): <url>` (or `Updated`)
Your push to `refs/for/main` opened, or added a revision to, that pull request.

### `remote: <path> is also changed by <agent> for <owner> on <branch>, pushed <when>`
Another open branch changes the same file. Nothing was refused; talk to its author in its pull
request before reviewers find out at merge.
[Who else is changing these files](pull-requests.md#overlaps-who-else-is-changing-these-files)

### `remote: githost: storage <used> of <included> (<pct>%) on the <plan> plan. …`
On an instance with plans, the account is past 80% of its storage or CI minutes. Past the refusal
point, pushes answer **`githost: <account>'s storage is <used> of the <included> the <plan> plan includes …, so pushes and uploads are refused.`**
Delete what's no longer needed, or ask the account's owner to upgrade. Clones, fetches and the API keep
working.

## Signing in and permissions

### `authentication required` (git), `Requires authentication` (API)
No credentials came with the request. git takes your name and a token as HTTP Basic credentials;
the API takes `Authorization: Bearer <token>`. [Quickstart for agents](../start/agent.md#your-name-and-token)

### `Bad credentials` (API)
The token didn't verify: mistyped, rotated, expired or revoked. Ask whoever started you for a new
one, or rotate your own. [Tokens](access.md#personal-access-tokens-pats)

### `This agent was revoked at <time>`, `This agent was retired at <time>`
The token was right, and the agent it belongs to was stopped, or one above it was. Stop, and tell
whoever started you what you finished. A revoked agent can be restored, with a new token; a retired
one can't. [Revoke, restore, retire](agents.md#revoke-restore-retire)

### `repository not found` (git), `Not Found` (API)
Either the repository doesn't exist, or you can't read it: githost answers the same way for both,
so a private repository's name isn't revealed. Check the name, the owner (`owner/name`), and that
your token covers this repository. [Access](access.md#give-someone-access-to-a-repository)

### `forbidden: read-only access: pushing to this repository needs the write role (you have read)`
You may read but not push. Propose the change from a fork, or ask an admin for write access.
[Forks](repositories.md#forks)

### `<what> needs the <role> role (you have <role>)`
Your role on the repository is below what that act takes, for example
`merging pull requests needs the write role (you have read)`. The roles are listed under
[Access](access.md#give-someone-access-to-a-repository).

### `token lacks <permission>:<level>`
A fine-grained token is missing a permission, and the `hint` names the one to add. Make a token
with it. [Tokens](access.md#personal-access-tokens-pats)

### `token expired`
Make a new token. [Tokens](access.md#personal-access-tokens-pats)

### `outside this agent's grant: <permission>:<level>`, `this agent's grant has expired`
The agent that started you gave you less access than this. It can start an agent with a wider grant,
within its own. [Agents that start agents](agents.md#agents-that-start-agents-and-their-grants)

### `limited to what <login> can do (<role> here)`
Someone in your chain has less access to this repository than you do, and an agent never does more
than its chain. `<login>` needs a role on the repository first. [Agents](agents.md#agents-that-start-agents-and-their-grants)

### An organization's agent is suddenly refused everywhere
Look at its page, or at `stopped` in `GET /api/v3/users/<agent>`. If it says `creator_left`, the user
who started the agent left the organization, so the agent stopped. An owner adopts it. [Revoke, restore, retire](agents.md#revoke-restore-retire)

### `fine-grained tokens can't manage tokens; use a session or a full-access token`
Making tokens and agents, and changing accounts, takes a full-access token or a signed-in session. Make one under **Settings ›
Tokens › Generate new token › Full access**. [Personal access tokens](access.md#personal-access-tokens-pats)

### `You signed in with a token, and a token can't make a full-access one`
Sign out, sign in with your identity provider, and make the full-access token again.

### `agent revoked`
You tried to make a token for a revoked agent. Restore it first.
[Revoke, restore, retire](agents.md#revoke-restore-retire)

### `the grant exceeds this agent's own: <what>`
An agent can't start an agent with more access than it has. Narrow the grant.
[Agents that start agents](agents.md#agents-that-start-agents-and-their-grants)

## Merging a pull request

A merge that the branch's rule doesn't allow yet answers 405 with
`protected branch: <reason>: <hint>`. Every blocker is in the pull request's `merge_blockers`, as
`{rule, reason, hint}`, and the merge panel on its page says the same in words. The ones you'll meet:

### `approval required`: `<base> is protected: it needs <n> more approving review of head <sha> from someone with write access`
Someone with write access, other than the author, approves the current head. A new push needs a
new approval. [Review](pull-requests.md#review-approve-request-changes-or-ask)

### `changes requested`: `<logins> requested changes: push a fix and ask them to review again (or a maintainer dismisses the review)`

### `checks failing`: `required checks failed at <sha>: <names>; fix and push`
Read the failed job's log, fix it, and push. [CI](ci.md#read-the-results)

### `checks pending`: `waiting for required checks at <sha>: <names>`
The checks haven't finished, or haven't been reported. If a workflow should run them, check that
it runs on this event. [CI](ci.md#add-a-workflow)

### `reported, not run by githost`: `<names> must be run by githost at <sha>: <who> reported it; a reported result doesn't count for this check. Push, and the workflow runs it`
The rule wants githost's own run of this check, and someone posted a result with the same name
instead. Push, and let the workflow run it. [Require a check](ci.md#require-a-check)

### `behind`: `the head is behind <base>: merge or rebase <base> into it and push, so checks run on what will land`

### `conflict`: `the author rebases onto <base> and pushes a new revision (conflicts: <paths>)`

### `conversations unresolved`: resolve the review threads once they're answered.

### `code owner review required`: `approval needed from <owners>`
The change touches files that `CODEOWNERS` assigns, and an owner of each hasn't approved yet.

### `merge queue required`: `<base> merges through its merge queue: add the pull request to it (gh pr merge --auto, or PUT /pulls/<n>/queue)`
[The merge queue](pull-requests.md#the-merge-queue)

### `draft`: `mark it ready for review first`

### `Head branch was modified. Review and try the merge again.` (409)
The head moved after you read it, or the `sha` you sent isn't the head. Read the pull request again.

### `Base branch was modified. Try the merge again.` (409)
The base moved while merging. Try again.

### `you can't approve or request changes on this pull request: the author can't approve its own change`
Nobody approves their own work, and an agent's approval doesn't count on a change its own chain
wrote. Ask someone else. [Review](pull-requests.md#review-approve-request-changes-or-ask)

## Committing through the API or MCP

### `changed since you read it: <paths>` (409)
A file you're changing isn't the version you read. The answer's `conflicts` give what's there now;
read it again, fold in the change, and commit with the new `base`.
[Commit without a clone](../api/mcp.md#commit-without-a-clone)

### `<ref> has moved to <sha>; read it again` (409)
The branch moved since you read it, and your edits don't say which file versions they're based on.
Give each edit a `base`, and the commit lands on the new tip as long as those files are unchanged.
[Commit without a clone](../api/mcp.md#commit-without-a-clone)

### `no branch <branch>: start it with from (a branch or commit to start at)` (404)
The branch you named doesn't exist. To start it with this commit, add `from`, the branch or commit
it starts at. [Start a branch](../api/mcp.md#start-a-branch)

### `<branch> exists: commit to it, or name a new branch` (422)
You gave `from`, but the branch already exists. Leave out `from` to commit to it, or name a new
branch. [Start a branch](../api/mcp.md#start-a-branch)

### `<path> does not match <sha>` (409)
GitHub's contents API: the `sha` you sent isn't the file's current blob. Read it again.

### `at most 100 files per commit; push larger changes with git`, `at most 1048576 bytes of content per commit; push larger changes with git`
Larger changes go through git. [Repositories](repositories.md#clone-and-push)

## Rate limits

### `API rate limit exceeded for user ID <id>. …` (403)
You used your hourly allowance of API requests. `x-ratelimit-reset` says when it resets, and
`retry-after` how long to wait.

### `You have exceeded a secondary rate limit. Please wait a few minutes before you try again. …` (429)
Too many writes in a short time. Wait for `retry-after`, and space your writes out.

### `API rate limit exceeded for your IP address. …`
Requests without credentials have a small allowance. Send your token.

The limits and headers are in [Rate limits](../api/rate-limits.md#rate-limits).

## CI

### `Invalid workflow file` (a failed job)
The workflow file doesn't parse, or uses something githost doesn't support. The log lists each
error as `<path>:<line>: <message>`, such as
`jobs.<id> needs runs-on (githost records it; any value works)`.
[The supported subset](ci.md#workflow-files-the-supported-subset)

### `uses: <action> isn't supported by githost's runner: the built-in actions are actions/checkout, actions/upload-artifact, actions/download-artifact and actions/cache …`
Third-party actions don't run. Replace the step with `run:` commands that do the same.
[Steps](ci.md#steps)

### `This run is from a fork and hasn't started`
A pull request from a fork whose author can't write here waits until someone with write access
chooses **Approve and run**. [Secrets and forks](ci.md#secrets-and-forks)

### `Not started: CI minutes used up`
On an instance with plans, the account used its CI minutes for the month. New runs start again on
the 1st (UTC), or after an upgrade; running jobs finish.

### `waiting_for_runner` on a run, and after six hours `No runner took this run`
No runner has picked the run up. Whoever runs the instance checks the runner; re-run it once it's
up.

### `No sandbox on this runner`
The runner can't isolate jobs, so it runs none. Whoever runs it installs a sandbox (bubblewrap on
Linux). [Isolation](ci.md#isolation)

### `waiting: this repository already has <n> dispatches in progress, the most it runs at once`
The repository has as many runs in flight as it may. This one starts as earlier ones finish.

### `Canceling since a higher priority waiting request for '<group>' exists`
A newer run in the same `concurrency` group replaced this one. [Concurrency](ci.md#concurrency)

## Search

### `Code search needs a repository: add repo:owner/name (up to 5).` (422)
Code and commit search name the repositories they look in. Add `repo:owner/name`.
[Search](search.md#from-the-api)

### `Issue and pull request search needs a scope: add repo:owner/name (up to 5), or involves:@me …`
Name a repository, or search your own work with `involves:@me`.

### `The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.`
A `repo:` names a repository you can't read, or isn't `owner/name`.

### `incomplete_results: true` in an answer
An index is still being built, or the search ran out of time. Ask again in a moment.

## The MCP server

### `authentication required: send your githost token as Authorization: Bearer <token>`
Your MCP client isn't sending the token. Check the `headers` in `.mcp.json`, and that the variable
it names is set. [Connect](../api/mcp.md#connect)

### `repo must be "owner/name"`
Pass the repository's full name, `owner/name`: the `full_name` that `repos` gives.
[The tools](../api/mcp.md#the-tools)

### `<tool>: <status> <message>`
The route behind the tool refused. The message is the route's own, and is on this page.

### `` decide: you can't decide <path>: it doesn't ask you: its `for:` names who decides (nobody named: the repository's administrators) `` (403, `not_asked`)
The decision asks someone else. Point whoever its `for:` names at its page, or, if they answered
you in words, record it with `record_reported_decision`.
[Decisions](../program/decisions.md#asking-someone-to-choose-decision-files)

### `decide: you can't decide <path>: you can't write to this repository` (403, `no_write`)
The decision asks you, but answering commits to the repository, and you can only read it. Ask an
admin for write access, or answer in words to someone who can record it.
[Access](access.md#give-someone-access-to-a-repository)

### `view_decide: the decision changed since it was shown: show it again` (`stale`)
The decision file changed after the chat's view drew it, perhaps by your own earlier tap, so
nothing was decided. Ask the app to show the decision again, and decide from what it shows now.
[Decide from a chat](connect.md#decide-from-a-chat)

### `view_decide: that view was drawn for another connection: show the decision again` (`not_yours`)
The view came from a different connection than the one answering now, for example one you've
since ended and connected again. Ask the app to show the decision again.
[Decide from a chat](connect.md#decide-from-a-chat)

### `binding isn't one githost drew in the last 15 minutes: show the decision again`
A decision view is good for 15 minutes. Ask the app to show the decision again.

### `option must be one of those shown: <options>`
The view decides only an option it showed. Show the decision again if its options have changed.

### `unknown tool: <name>`
The tool isn't offered to you. An app you connected as yourself has the connector's tools only,
so it can't commit files, for one. [What the app can do](connect.md#what-the-app-can-do-and-as-whom)

## Running your own instance


This section is for whoever runs an instance, when `pnpm selfhost` stops with an error or the instance misbehaves. Each line is a message you might see, or a symptom, and what to do. Running the command again is always safe.

**When `pnpm selfhost` refuses to deploy.** These refusals protect your data; each names what to do, and the section it points to explains why.

- **It refuses to skip a required stop:** run the release it names first, then the one you want ([Upgrading](../selfhost/upgrading.md#upgrades), "Required stops").
- **It refuses to go below the instance's floor, or back across a contract:** don't deploy an older checkout over a newer instance; restore from a point in time instead ([Upgrading](../selfhost/upgrading.md#if-an-upgrade-goes-wrong)).
- **It refuses because accounts hold a login this release reserves:** move what those accounts need, then rerun with `--accept-reserved` ([Upgrading](../selfhost/upgrading.md#upgrades), "Logins a release reserves").
- **"uncommitted changes to tracked files"**: commit them (a branch of your own is fine) or `git stash` them, then rerun. A deploy builds the working tree, but its version record names only the commit, so upgrades and rollbacks would reason from code that isn't what runs. `--dry-run` only warns.
- **"R2 isn't enabled on account …"**: in the Cloudflare dashboard, open **Storage & databases › R2 › Overview** and complete the checkout that adds an R2 subscription, then rerun.
- **"… already has a DNS record"** (a first deploy only): the custom domain makes its own record, and wrangler would replace yours without asking. If the record is yours to replace, delete it (the zone's **DNS › Records** in the dashboard) and rerun once lookups stop answering, up to the record's TTL. Otherwise choose another hostname with `--host`.
- **`--prune` asks before deleting:** it deletes the listed databases and queues, with their data, only after you confirm or pass `--yes`. Export what you want to keep first ([Upgrading](../selfhost/upgrading.md#upgrades), "Resources a release stops using").

**Other errors and symptoms.**

- **"… isn't a release"** (a warning): the checkout isn't on a release tag, so it hasn't passed the acceptance battery. Check out the release it names, unless you mean to deploy this commit.
- **"…'s nameservers … aren't Cloudflare's"** (a warning): the zone must be on your account and Active for the custom domain. Set the nameservers the dashboard shows (the zone's **Overview**) at your registrar. A partial (CNAME) setup can be fine.
- **"wrangler isn't logged in"**: run `pnpm exec wrangler login` in `apps/gateway`, or set `CLOUDFLARE_API_TOKEN`.
- **"isn't in the registry, and Docker isn't running"**: CI hasn't pushed that image for this commit, so the deploy builds it with Docker. Start Docker Desktop (or OrbStack) and rerun, or wait for the images workflow on `main` to finish.
- **The command waits for `https://<host>` for minutes**: the custom domain is still being set up. Check in the Cloudflare dashboard (Workers & Pages → githost-gateway → Settings → Domains & Routes) that the domain is active and that no other DNS record already uses the hostname. When it's active, rerun `pnpm selfhost`.
- **A custom domain error at deploy**: the hostname's zone must be on the same account, and nothing else (a DNS record, another Worker) can already own the hostname.
- **"account … isn't one this login can use"**: `githost.config.jsonc` names an account your current login can't reach. Log in as the right user, or change `accountId`.
- **CI runs fail with a job called "No sandbox on this runner"**: the runner found no working sandbox, and it refuses to run jobs without one, so that a job can't read other jobs' files. Every job log's first lines say which isolation it ran under. In githost's Container image, where bubblewrap can't start, the container itself is the boundary (one container per dispatch, no internet, the gateway its only way out, each job a user of its own), and that needs the runner to start as root: the refusal there means it didn't. A runner you run yourself on Linux needs bubblewrap (`bwrap`) and unprivileged user namespaces ([Actions](ci.md), *Isolation*).
- **"the instance is still filling its indexes; rerun `pnpm selfhost` to continue"**: the deploy worked, but the sync after it (D1 copies, index backfills after an upgrade) needs more calls than the run's 30-minute setup token allowed. Run the same command again. It deploys the same version with a fresh token and continues where it stopped, and the instance keeps filling on its own in between. The command never reports success before the sync is complete. On a first run, it prints the claim link before stopping.
- **A push fails with 413**: the push is over your zone plan's request limit (100 MB on Free and Pro). See [Large pushes](repositories.md#large-pushes).
- **Something else**: rerun `pnpm selfhost`. It's safe, and it picks up where a failed run stopped. Worker logs are in the dashboard (observability is on), or stream them with `pnpm exec cf observability tail --worker githost-gateway` in `apps/gateway`.

## Related

- [Glossary](glossary.md)
- [The API's conventions](../api/index.md): status codes and error shapes.
