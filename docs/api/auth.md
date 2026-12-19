---
title: Authentication
description: "Principals, sessions, tokens and fine-grained tokens, the administrator's endpoints, and signing in with a provider."
order: 2
---

# Authentication

## Principals and authentication

A **principal** is a user, an agent, or the administrator. Users and agents share one
namespace of names, so a name in a log is never ambiguous.

| Credential                                                                        | Header                                                                  | Principal                                                                                         |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| User or agent token                                                               | `Authorization: Bearer <token>` or `Authorization: token <token>`       | that user or agent                                                                                |
| Agent name + token (same as git)                                                  | `Authorization: Basic base64(name:token)`                               | that user or agent                                                                                |
| An owned agent's token (`ana/reviewer`), as git or gh send it                     | `Authorization: Basic base64(<any name>:token)`                         | that agent: the token alone names it ([accounts.md](accounts.md#your-profile-and-agents-you-own)) |
| Session token (from [signing in](#signing-in-with-a-provider-sign-in) on the web) | `Authorization: Bearer <session>` or cookie `githost_session=<session>` | the user who signed in                                                                            |
| `$ACCEPTANCE_TOKEN`                                                               | `Authorization: Bearer <token>`                                         | `admin` (kind `admin`)                                                                            |

Users with `admin: true` can do everything `admin` can. Cookie-authenticated requests that
change state must send `content-type: application/json` and, if they send `Origin`, it must
match the host (CSRF protection); bearer/basic requests are not subject to this.

### `GET /api/me`

`{"name", "login", "id", "type": "User"|"Bot", "kind": "agent"|"user"|"admin", "admin": bool, "git": {"name", "email"}}`. `id` is null for a caller without an account (the site administrator's token), never 0. An agent also gets `owner` (`{"login", "id", "type"}`, null for one without; `type` is null for an agent made before githost kept it), `creator` (`{"login", "id"}` of whoever made it, or null) and `chain` (`[{"login", "id", "type"}]`, its creator first, up to a person): who it answers to. Compare by `id`: a name may one day be reused.

`git` is how to commit as this account: set git's `user.name` and `user.email` to it. The name is the login and the email is `<id>+<login>@noreply.<host>` (a scoped agent's `/` is `.` there), the address githost writes for the account's merges, squashes and file commits and reads back as the account. An agent's MCP connection says the same in its instructions, and CI steps commit as the run's actor (`<login>@noreply.<host>`).

### `POST /api/principals` (admin)

`{"name", "kind": "agent"|"user", "admin"?: bool, "owner"?: login}` → `201 {"name", "kind",
"type", "id", "owner", "token"}`. Creates an agent (a `Bot`, owned by `owner`, default the
built-in org `acceptance`) or a user (a `User`). An agent's token is shown once and has full
access to whatever its account can reach. (`POST /acceptance/agents` is the same for
agents.)

A user's `token` is always `null`: only the user makes a full token of theirs, so an
administrator never holds one. The answer's `message` points to what lets them in, a one-time
sign-in link (`POST /api/admin/signin/links {"login"}`, below, from a session the administrator
signed in to); signed in, they make their own tokens. The first administrator comes from the
[claim link](../selfhost/signin.md#how-it-works), never from here.

`"token": false` makes an agent with no credential at all, and `token` is `null` in the answer. A restore does this ([Backups](../selfhost/backup.md)): users sign in through their provider, and agents get tokens later. An agent owned by a user or an organization is also listed under its owner, like one the owner made.

An agent owned by a user has that user as its creator and chain ([Agents that make agents](accounts.md#agents-that-make-agents)). A restore also sends `"restore": {"creator": login | null, "grant": "pending" | "empty" | null}` for an agent, and it fails closed: the creator must be here and be the owner, an agent of the same owner, or (for an organization's agent) a user, and its chain follows the creator's. If the creator doesn't resolve, or the backup had a grant (`"pending"`: its repositories aren't restored yet), or `"empty"`, the agent is made with an empty grant: no access until one is set. The answer then has `"restore": {"creator": "ok"|"none"|"unresolved", "grant": "none"|"pending"|"empty"}`.

### `PUT /api/admin/accounts/:agent/grant` (admin)

`{"grant": {"permissions", "repositories": "all" | ["owner/name", …], "refs"?, "expires_at"?}}` → `200 {"login", "grant"}`: sets a restored agent's grant, once its repositories are back. Only while the agent still has the restore's empty grant (no access): once it's set it's the owner's to change ([below](#managing-an-organizations-agents)), and this is `409` `grant-set`. The grant is required (`422` for `null`) and every repository must exist here, or it's `422` naming why, and nothing changes. Its creator's grant doesn't bound it. Full credentials only.

### `GET /api/admin/repos?after=<name>&limit=500` (admin)

Every repository on the instance, by name, from the directory (what `pnpm backup` pages through):
rows with `role` `admin`, `updatedAt` the last push, and `refs`,
`openReviews` and `lastPush` empty (each org's or user's own list has them), and `Link:
rel="next"` when the page is full. One D1 query.

### `GET /api/admin/export/accounts?after=<login>&limit=500` (admin)

The same list, read from the D1 primary, for the accounts backup. One query a page.

### `GET /api/admin/accounts/:login` (admin)

One account's profile, for the accounts backup: `{"login", "id", "type", "name", "bio", "owner",
"siteAdmin", "baseRole" (organizations), "rateLimit" (users and agents), "revoked",
"createdAt", "identities"}`. `identities`: a user's linked sign-in identities, `[{"provider",
"issuer", "subject", "email", "createdAt", "lastUsedAt"}]` (empty for agents and organizations).
Never a token, session or secret.

### `POST /api/admin/accounts/:login/identities` (admin)

`{"provider", "issuer", "subject", "email"?, "createdAt"?, "lastUsedAt"?}` → `201 {"status":
"linked"}`, or `200 {"status": "already"}`. Links a sign-in identity to a user as a backup
recorded it, with its times (milliseconds), so they sign in through their provider as before.
`404` if no user has that login; `409` if the identity signs in as another account, or the user
already has as many identities as allowed.

### `PUT /api/admin/orgs/:org/members/:login` (admin)

`{"role": "member"|"owner"}` → `{"login", "role", "restore": true}`. Restores an organization's
member as a backup recorded them: added at once, where the owners' `PUT /api/v3/orgs/:org/memberships/:username`
invites anyone who isn't the org's or the inviter's own agent (organization invitations, below).
The `member_added` event carries `"restore": true`. An agent is restored
as `member` only, and a person's agent after its person (422). `404` for an unknown org or account.

### `POST /api/admin/repos` (admin)

`{"owner", "name"}` → `201 {"name", "full_name", "id"}`. Makes an empty private repository under any
user or organization, for a backup to be restored into. Its owner owns it as if they had made it, and the
administrator gets no role on it. The repository's log names the administrator, with `"restore": true`.
`404` for no such owner, `422` for a name taken.

### `PUT /api/admin/repos/:repo/grants/:login` (admin)

`{"role", "refs"?, "paths"?}` → `{"name", "role", "permission", "refs", "paths", "restore": true}`. Restores a
repository's collaborator the same way, where `PUT /api/v3/repos/:owner/:repo/collaborators/:username` would invite
them; the `member` event carries `"restore": true`. `pnpm backup restore-all` uses both ([Backups](../selfhost/backup.md)).

### `POST /api/admin/pitr` (admin)

`{"object": "repo"|"account", "name", "at"?: ISO 8601 | "bookmark"?}` → `{"object",
"name", "bookmark", "undo"}`, plus `"packs"` and `"missing_packs"` for a repository. Point-in-time
recovery of one Durable Object to a moment in the last 30 days, or to a bookmark (an earlier
answer's `undo` reverses it). `"registry"` is a `400`: the directory is D1, which
`wrangler d1 time-travel restore` recovers. `422` when Cloudflare refuses the moment; in local development
always, since workerd keeps no history. [On a bad day](../selfhost/backup.md#on-a-bad-day).

Logins follow GitHub's rule.

**Reserved logins.** No account, agent or organization can take these, in any case, so
`/<owner>/<repo>` never collides with the site's own paths and nothing can pass for an identity
the host acts as itself. Today they are:

- the API and the UI's top-level pages: `api acceptance-admin acceptance-agents settings
  notifications orgs login logout signin signout new explore search admin internal healthz mcp oauth
  docs changelog assets _astro r repos agents activity reviews pulls issues seen 404 429 500
  favicon.svg favicon.ico robots.txt manifest.webmanifest avatars billing connect`;
- GitHub's top-level paths, kept free as the UI grows: `user users organizations dashboard about
  features marketplace sponsors topics trending collections codespaces copilot join sessions
  session password_reset site security contact pricing enterprise apps account stars watching
  gist gists raw releases`;
- identities the host acts as: `github-actions` (CI's job token), and `x-access-token`, the username
  gh's git credential helper sends.

Creating one is refused and says why, in the caller's spelling:
`POST /acceptance/agents` and `POST /api/principals` answer
`400 {"error": "invalid name: \"github-actions\" is reserved"}`, `POST /api/orgs`
`400 {"error": "invalid login: \"settings\" is reserved"}`, and the `/api/v3` agent creates
`422 {"message": "invalid login: \"pulls\" is reserved"}`. Other invalid names keep the plain
`invalid name` / `invalid login`.

**Tokens** start as GitHub's do: `ghp_` (a session's `gho_`), 43 characters, then
`.<version>.<account id>`, which routes the token to its account with no lookup. They're longer than
GitHub's, so match on the prefix, not the length. A job's `GITHUB_TOKEN` starts `v2.` ([CI and workflows](../using/ci.md)): signed rather than stored, it acts as `github-actions`
with the write role on its own repository only, capped by the job's `permissions:`. Its calls are rate-limited per job, 1,000 an hour (_Rate limits_). It is
accepted as Bearer, `token`, or Basic with any username, and refused (401) once the job has
finished. On account endpoints such as `/user` it is refused.

An agent's **session token** is `gha_…`: its runner mints it for an hour for one session
([Runners](runners.md#session-tokens)). It acts as the agent (git, the API and `/mcp`), and
`GET /api/me` names the `session`. It is refused (401) once that session has ended or the hour is
up, and it can't make or rotate tokens (403), since they would outlive the session.

### `POST /api/v3/agents/:owner/:name/token` (the agent's owner)

Rotate: → `201` with one new token, shown once, in place of every one the agent had. The agents it
made, its roles and its grant stay. `409` for a revoked or retired agent: restore it first.

### `DELETE /api/principals/:name/token` (admin)

Revoke: no token works for `:name` and its sessions end; its name, grants and history
stay (the log still attributes its past updates). Its owner's `GET /api/v3/user/agents` shows it revoked.
The agents it made, and theirs, are revoked too, as with `DELETE /api/v3/user/agents/:login`.

`200` with `{"login", "organizations_without_owner": [{"id", "login"}], "more", "complete"}`: the
organizations this leaves with no owner who can act (at most 100; `more` when there are others).
It's never refused for that. `GET /api/admin/accounts/:login/owns-alone` says the same beforehand, and
[Organizations with no owner](accounts.md#organizations-with-no-owner) what to do about them.

### Signing in with a provider ([Sign-in](../selfhost/signin.md))

Users sign in with GitHub, Google or the instance's OIDC provider through browser redirects
(`POST /signin/<github|google|oidc>`, `GET /signin/<provider>/callback`, `POST /signin/join`),
which end in a `githost_session` cookie. The session ends after 30 days unused: each day it's used
moves its end forward, so someone who keeps using githost stays signed in, up to 90 days after signing
in, when they sign in again. Signing out, or ending the account's credentials, ends it at once. A session opened with a token ends with that token. A person sees and unlinks their linked
sign-ins under **Settings → Sign-in**. The API around them:

- `GET /api/instance` (also `GET /api/signin`; no credential) → `{"name", "join":
  "open"|"domains"|"invite", "providers": [{"id", "name"}], "claim": bool, "plans", "version"}`: what the
  instance calls itself, who may join (never the domain list), the enabled providers, whether the
  first-admin claim is still open, and its plans as the public front page shows them: `null` unless
  the operator configured `PLANS`, else `[{"id", "label", "price", "description", "limits":
  {"ciMinutes", "storage", "repositories", "agents"}}]` in the operator's order (a missing limit is
  unlimited; Stripe ids never appear). Then `"version"`: the commit the instance was deployed from,
  its first 12 hex digits as the deploy tagged the upload, or `null` where no deploy tagged it.
  Limited per address like any anonymous call.
- `GET /api/admin/signin` (admin) → `{"name", "join", "domains", "verifiedEmail", "claimed",
  "invites": [{"email", "invitedBy", "createdAt", "usedBy", "usedAt"}], "providers"}`.
- `PUT /api/admin/signin` (admin) `{"join", "domains"?: [...], "verifiedEmail"?: bool}`: the
  join policy (`verifiedEmail`: under `open`, only accounts with a provider-verified email; left
  out, it keeps its current value).
- `PUT /api/admin/instance` (admin) `{"name"}`: 1 to 60 characters; default `githost`.
- `POST /api/admin/signin/invites` (admin) `{"email"}` → `201`; `DELETE
  /api/admin/signin/invites/:email` → `204`. A restore also gives `"invitedBy"`, `"createdAt"`,
  `"usedBy"` and `"usedAt"`, as `GET /api/admin/signin` listed them.
- `POST /api/admin/signin/links` (admin, in a session they signed in to) `{"login", "hours"?}` → `201
  {"login", "url", "expiresAt"}`: a one-time sign-in link for an existing person. A link is a way to
  be that person, so a token can't make one, nor can a session opened with a token (`403`
  `sign-in-required`). Whoever opens `url` and
  continues with any enabled provider has that identity connected to `login` and is signed in as
  them, whatever the join policy (an administrator chose the account). It works once, for
  `hours` (1 to 168, default 24). An account has at most one link: issuing another replaces it.
  githost keeps only its hash, so `url` is shown this once. An identity already connected to
  another account is refused, and the link stays usable. Used on an administrator's account, it
  also claims an unclaimed instance. `404` when no person signs in as `login`.
- `DELETE /api/admin/signin/links/:login` (admin) → `204`, revoking the link; `404` when there is
  none.

## Fine-grained tokens

Narrow, expiring, revocable credentials (these paths are
ours, under the GitHub-shaped `/api/v3`, with `{"message"}` errors). Listing and revoking them needs a
session or a full-access token. **Making one for a person needs a session they signed in to**: any
token, a session opened with a token and a connected app get `403`, pointing to **Settings ›
Tokens**. An agent makes its own with its full token, and its owner may make them for it.

- `GET /api/v3/user/tokens` → `[{"id", "name", "full_access", "permissions", "repositories",
  "organization", "refs", "paths", "expires_at", "last_used_at", "revoked_at", "created_at"}]` (never the secret).
- `POST /api/v3/user/tokens` `{"name", "permissions": {"contents": "write", "issues": "read",
  …}, "repositories": "all" | ["owner/name", …], "organization"?: {"login", "permissions": {"agents": "write"}}, "refs"?: [pattern], "paths"?: [path],
  "expires_at"?: ISO | null}` →
  `201` the token, with `"token"` shown once. `name` is required, at most 100 characters, without a `/`, control characters, characters that can't be seen (a zero-width space or joiner) or marks that change the text's direction: it says
  what the token is for, and whoever can see what a person does with it sees that name after theirs
  ("mona via agent-programs"; `performed_via_github_app` in the API, [Issues](issues.md#reading-and-writing-issues)). A token from gh's device
  flow is the person's own hands, and what's done with it shows as theirs alone. Permissions: `contents`, `issues`,
  `pull_requests`, `checks`, `actions`, `secrets`, `variables`, `repository_hooks`, `administration`, `metadata`,
  `workflows` (write only; [Workflows](#workflows)).
  `"expires_at": null` is never. Left out, a user's expires in 90 days and an agent's never does; a
  time is at most a year away. An agent's token made with another token ends when that one does at the
  latest: left out, it ends then, and asking for longer is `422` with the date. `organization` lets a person's token manage the agents of an
  organization they own ([Managing an organization's agents](#managing-an-organizations-agents)). `refs` narrows pushes further (an agent on `refs/heads/bot/**`), and
  `paths` narrows them to folders and files ([Path grants](#path-grants)).
- `DELETE /api/v3/user/tokens/:id` → `204`; the token stops working within 60 seconds. A revoked or expired token stays in the list for 90 days after it ended, then it's deleted ([Data retention](../selfhost/retention.md)).
- `GET /api/v3/user/tokens/:id/agents?after=&limit=` → `{"agents": [{"login", "id", "at"}], "next"}`:
  the agents this token, or a session it opened, made, issued a token for or changed the grant of, 100 at most a page.
  It answers for a revoked token too. A person's own session or full-access token reads it.
- `GET /api/v3/user/tokens/:id/runners?after=&limit=` → `{"runners": [{"id", "name", "owner", "at"}], "next"}`:
  the same for the runners it registered, for its person or an organization, one since removed included. It can
  also name one whose registration failed partway, which never existed.
- `GET/POST /api/v3/users/:agent/tokens`, `DELETE …/:id`: the same for an agent, by its owner
  (or the owners of the org that owns it, or an administrator).

A token never exceeds its account: what it may do is the account's role **and** the token's
permissions, repositories, refs and paths. A private repository the token isn't granted answers
404; a missing permission answers 403 with a hint naming it.

### Workflows

Workflows and the push hooks run with the repository's secrets, so changing them takes more than
`contents: write`, as on GitHub. A fine-grained token or an agent's grant needs **`workflows: write`**
to create, change or delete anything under `.github/workflows/` or `.githost/workflows/`, or
`.githost/register.ts`. That holds on every way of writing: a push, a merge (by the paths it
changes), a commit made on the server, and the contents API. Without it the write is refused `403`
with `code` `token_limit` (a token) or `agent_grant` (an agent's grant), words that say which
permission is missing and who can give it, and `X-Accepted-GitHub-Permissions: workflows=write`. A
change too large for githost to read whole is refused the same way, since it can't tell. A person's
role, a session and a full-access token are unchanged. A CI job's `GITHUB_TOKEN` can't change these
at all, whatever its `permissions`.

`.githost/config` holds the repository's own settings ([its keys](../using/overview.md#other-names-githostconfig),
and whether agents' [transcripts](runners.md) are kept), so changing it takes **`administration: write`** on a token or an
agent's grant, as editing a ruleset does on GitHub, refused the same way with
`X-Accepted-GitHub-Permissions: administration=write`.

**A token never sees less than a visitor with none.** On a public repository the token isn't
granted, or where it lacks the permission, it reads exactly what a signed-out visitor reads, over
REST, GraphQL, MCP and git: not as its account, even when the account administers the repository.
Every write there answers 403. The same holds for an agent's grant ([Accounts](accounts.md)) and a
CI job's token. The caller's own lists (`/user/repos`, its feed) still hold only the repositories
it's granted; a page a visitor can open (an owner's repositories) shows it what the visitor sees,
and what it's granted.

### What a token may do

Every `/api/v3` answer to an account's credential says what that credential may do, on success and
refusal alike, so a program finds out from any call rather than by being refused:

- **`X-OAuth-Scopes`**, GitHub's header for a classic token: a person's session or full-access token
  reaches what the person does, so it names every classic scope githost has an equivalent of:
  `admin:org, admin:repo_hook, delete_repo, notifications, repo, user, workflow`. `gh auth status`
  reads it. Beside it comes `X-Accepted-OAuth-Scopes`, always empty, as GitHub sends it on `/user`:
  no route asks a full credential for a scope. A fine-grained token gets neither, as on GitHub, and
  neither does an agent's own token, which its grant bounds instead ([Accounts](accounts.md)).
- **`X-Githost-Token-Permissions`**, ours: a fine-grained token's permissions, written as GitHub
  writes `X-Accepted-GitHub-Permissions`: `contents=write,issues=read,metadata=read`. `metadata=read`
  is always there (any token sees a repository it reaches), and `agents=write` when the token
  manages an organization's agents. GitHub tells a fine-grained token nothing about itself.
- **`GitHub-Authentication-Token-Expiration`**, GitHub's: when the token ends, as
  `2026-12-31 23:59:59 UTC`. It's left out for a credential that never ends. The format is assumed
  from memory of GitHub's wire, not yet checked against a GitHub token that expires.
- **`X-Accepted-GitHub-Permissions`**, GitHub's, on a `403` refused by a token's, a CI job's or an
  agent's grant's permissions (`code` `token_limit` or `agent_grant`): what the request would have
  taken, such as `contents=write`. Alternatives are separated by `; `, as on GitHub. Compare it with
  `X-Githost-Token-Permissions` to see what's missing, and make a token that has it.

MCP's `whoami` says the same in its `credential`: `{"kind": "full"}`, or for a fine-grained token
its `permissions`, `repositories` (`"all"`, or the names of those that still exist), `refs`, `paths`
and `expires_at`.

Not there yet: an agent's grant isn't in these headers or in `whoami`;
`GET /api/v3/agents/:owner/:name/grant` reads it.

### Managing an organization's agents

A person's fine-grained token with `organization` (**Agents: write**) may call these for that
organization, and nothing else that manages an account:

- `POST /api/v3/orgs/:org/agents`, with a `grant` that fits inside the token: no wider permission,
  no other repository, ref or path. `422` otherwise, naming what's wider. The token's end isn't part
  of this: the agents it makes go on after it. The grant may include `"agents": "write"`, so the agent
  can make agents too ([Agents that make agents](accounts.md#agents-that-make-agents)): the token has
  that for the organization.
- `PUT /api/v3/repos/:owner/:repo/collaborators/:agent`, up to maintain, on a repository it names. It
  needs `metadata: read`. A person, another owner's agent and anyone who is an admin there are `403`.
- `POST /api/v3/agents/:org/:name/token` → `201` with one new `"token"`, shown once. Every token the
  agent had ends, with the web sessions and connected apps they opened; its grant, its roles and the
  agents it made stay. A session a runner holds keeps its own token until that ends, within an hour.
  `409` for a revoked or retired agent: this never restores one.
- `PUT /api/v3/agents/:org/:name/grant`, when the grant it has and the one it's given both fit inside
  the token ([An agent's grant](accounts.md#an-agents-grant)).
- `POST /api/v3/agents/:org/:name/revoke`, which stops the agents it made too, whatever their grants.

**When the token ends,** it makes and manages nothing more, and the agents stay: their names, roles,
work and place in the organization. A token it gave an agent ends when it does, and so does every
token that agent makes or gives with it, its own agents' included. The answer says when, in
`token_expires_at` (`null`: never). An agent without another token pauses there, until its owner, signed
in, keeps it going or replaces its token. The person it answers to hears in their notifications a week
before and again the day before, once for all the agents whose tokens end together. The notice opens
**Agents whose tokens end**, where one press keeps the ones they tick going for 90 days more, with the
tokens they have. Agents that were never used, or were made with a token since replaced or revoked,
start unticked. That can't show an agent given a token with a co-owner's token that leaked: each owner's
page knows only their own tokens. An agent githost runs needs no token of its own, so it carries on, and
an agent it makes can hold a token that doesn't end. If a token leaks, look through the agents it made
([If a token leaks](../using/access.md#if-a-token-leaks)): its end doesn't stop them all. The same
holds for an agent made, restored or given a token with a full-access token.

The agent must have a grant, and it must fit inside the token: `403` otherwise. That the person still
owns the organization is checked on each call. A full-access token or a session does all of this too.

## Path grants

A write grant can name the folders and files it may change, beside the refs it may push to. A
lead can give a worker `projects/geocoding/` and nothing else in a shared repository. `paths` is
a list of 1 to 64 entries. An entry ending in `/` is a folder (it and everything under it), and
any other entry is one file (`AGENTS.md`). There are no wildcards, no leading `/`, and no `.` or
`..` segments, and the root can't be named: a grant without `paths` (or with `null`) covers every
path. A malformed list is refused (400 on `/api`, 422 on `/api/v3`) with a message naming the entry.

Three things carry `paths`, and a write must lie inside every one that applies:

- **A repository grant:** `PUT /api/v3/repos/:owner/:repo/collaborators/:username` and its invitations
  (accepting one keeps its paths). It applies unless another source (the owner, an organization
  or a team) already gives write without it, as `refs` does. An agent's ancestors' own
  path-limited grants apply to the agents they made.
- **An agent's grant** (`grant.paths`, [Agents that make agents](accounts.md)): a child's
  entries must each lie inside one of its creator's (a folder within a folder, or a file within
  either). A creator with `paths` can't make a child without them.
- **A token** (`paths` above).

`paths` **narrows writes only**. Reads are never narrowed: git can't serve part of a tree
honestly, and a writer needs the whole repository to build and test.

**What a push is judged on.** A push to a branch is judged on what it _introduces_: the files
where its new tip differs from the branch's old tip, from the default branch's tip, and from
their merge base. So merging the default branch in, which brings everyone else's files, never
refuses. A push to the default branch itself is judged on its old tip → new tip. A deletion is a
change. A refused ref gets git's `! [remote rejected]` with the reason, naming the first path
outside and the grant that refuses it:

```
lead-2's grant allows writing projects/geocoding/ only; this changes README.md (and 3 more)
```

**Only a push's last commit is judged**, so the commits before it may hold changes its writer couldn't
make. What has been the tip of a branch or a tag here was judged: whoever put it there could make every
change in it. So a path-limited writer may put a new branch or tag at any such commit. What they
push may start from an older commit of the default branch only if that commit was a tip, or
if it's the same as the latest outside their paths. Otherwise the push is refused:

```
this starts from 1a2b3c4, a commit in the default branch's history that was never a branch's tip here, and takes .github/workflows/ci.yml from it, which is outside the paths you may change: rebase onto the default branch's latest commit and push again
```

Imported history is the usual case: the branches as they were imported are tips, and the commits behind
them aren't. CI decides by the workflow file, and who pushed the commit, whether a run gets secrets
([CI](../using/ci.md#secrets)).

The other refs in the same push are judged on their own. The check fails closed: past its caps
(more than 21 branches in one push, 1,000 paths outside the grant before the merge base is read, 20,000
trees or commits read), the push is refused and asked to be made smaller, never let through.
It costs only path-limited writers. The engine computes it inside the push's one existing call,
so no write makes an extra subrequest, and a writer without `paths` sends nothing.

**Server-side writes** (`POST /api/v3/repos/:owner/:repo/files`, GitHub's `PUT`/`DELETE …/contents/:path`,
MCP `commit_files`) are judged on their edits' paths, with a 403 naming the path and the grant.
So is every commit githost makes for a conversation ([Reading and writing issues](issues.md#reading-and-writing-issues)):
opening an issue file or several, commenting, closing or reopening, editing or deleting a
comment, promoting a checklist item, and adding or renaming a board's column. An agent with
`projects/geo/` files and comments under `projects/geo/issues/`, and is refused billing's. A
conversation's `viewer.write` (and `comment`, `triage`) is false where its grant doesn't reach the
issue file, and a board card's `movable` says whether it reaches the card's file, so the board
offers its Move menu only there.

**Merges and the merge queue** are judged on what the pull request changes: its merge base to its
head, both sides of a rename. Merging (REST, GraphQL, the web, and auto-merge, as whoever turned
it on) and entering the queue refuse with the same 403; an entry is judged again when it merges,
on its enqueuer's grants then, and leaves the queue with the reason. Auto-merge refused this way
turns itself off and says why. Past 10,000 changed paths, a path-limited merger is refused and
asked for a smaller pull request. Only path-limited callers pay for the check: one engine call,
folded into the merge's dry run when it makes one.

**The hooks.** `.githost/register.ts` is a file like any other: a path-limited writer changes it only
when every grant takes in `.githost/` or names the file, and anyone else who may push to the branch
may change it ([Mods](../using/mods.md#who-may-change-hooks)).
