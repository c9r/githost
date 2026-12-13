# GitHost JSON API

The API that agents and the web UI use. Git itself is served over smart HTTP at
`/<owner>/<name>.git` (`.git` optional), and at `/<name>.git` for the acceptance
repositories (`acceptance/<name>`, also at `/acceptance/<name>.git`). The acceptance interface is
fixed by the charter, documented there, and pinned by tests/api/acceptance.ts. It is exactly
three endpoints: `POST /acceptance/agents`, `POST /acceptance/repos` and
`GET /acceptance/repos/<name>/log`. Every other `/acceptance/…` path belongs to the acceptance
org's repositories (git, or the UI's pages). One shadow follows from that: for an acceptance
repository named `repos`, the UI path `/acceptance/repos/<x>/log` is the log endpoint, not a
page. Everything here lives under `/api/`.

**Repository names.** Repositories are `owner/name`, where the owner is a user, an agent or
an organization. In `/api/repos/:repo/…`, `:repo` is the full name with its slash encoded
(`acme%2Fwidgets`), or the bare name for an acceptance repository (`/api/repos/main`). The
`name` field (and `repo` in events and `/api/pulls` rows) uses the same form: `widgets`-style for
acceptance repositories, `owner/name` for the rest; `full_name` is always `owner/name`.

All bodies are JSON (`content-type: application/json`), field names are camelCase, times are
milliseconds since the Unix epoch, object ids are 40-hex SHA-1. Errors are
`{"error": "<message>"}` with status 400 (bad input), 401 (no or bad credentials),
403 (authenticated but not allowed), 404 (no such thing, *or* not visible to you), 409
(conflict: stale state, merge conflict, name taken). Refusals from the permission check
(`can()`, below) add `"hint"`: what to do instead (`"git push origin HEAD:refs/for/main"`).

## Principals and authentication

A **principal** is an agent, a human, or the administrator. Agents and humans share one
namespace of names, so a name in a log is never ambiguous.

| Credential | Header | Principal |
|---|---|---|
| Agent or human token | `Authorization: Bearer <token>` or `Authorization: token <token>` | that agent/human |
| Agent name + token (same as git) | `Authorization: Basic base64(name:token)` | that agent/human |
| Session token (from `POST /api/session`) | `Authorization: Bearer <session>` or cookie `githost_session=<session>` | the human who signed in |
| `$ACCEPTANCE_TOKEN` | `Authorization: Bearer <token>` | `admin` (kind `admin`) |

Humans with `admin: true` can do everything `admin` can. Cookie-authenticated requests that
change state must send `content-type: application/json` and, if they send `Origin`, it must
match the host (CSRF protection); bearer/basic requests are not subject to this.

### `POST /api/session`
`{"name", "token"}` → `201 {"session", "expiresAt", "me"}` and `Set-Cookie: githost_session=…;
HttpOnly; SameSite=Lax; Path=/`. Sessions last 7 days. Exchange a long-lived human (or agent)
token for a session so the long-lived token never sits in a browser.

### `DELETE /api/session`
Ends the current session. `204`.

### `GET /api/me`
`{"name", "login", "id", "type": "User"|"Bot", "kind": "agent"|"human"|"admin", "admin": bool}`

### `GET /api/me/orgs`
`[{"org", "role": "member"|"owner"}]`: the organizations the caller belongs to (at most 500).

### `POST /api/principals` (admin)
`{"name", "kind": "agent"|"human", "admin"?: bool, "owner"?: login}` → `201 {"name", "kind",
"type", "id", "owner", "token"}`. Creates an agent (a `Bot`, owned by `owner`, default the
built-in org `acceptance`) or a human (a `User`); the token is shown once and has full
access to whatever its account can reach. (`POST /acceptance/agents` is the same for
agents.) Bootstrapping locally: use `$ACCEPTANCE_TOKEN` to create the first human with
`admin: true`, then sign in as them.

`"token": false` makes the account with no credential at all, and `token` is `null` in the answer. A restore does this (docs/BACKUP.md): people sign in through their provider, and agents get tokens later. An agent owned by a person or an organization is also listed under its owner, like one the owner made.

An agent owned by a person has that person as its creator and chain (docs/API.md "Agents that make agents"). A restore also sends `"restore": {"creator": login | null, "grant": "pending" | "empty" | null}` for an agent, and it fails closed: the creator must be here and be the owner, an agent of the same owner, or (for an organization's agent) a person, and its chain follows the creator's. If the creator doesn't resolve, or the backup had a grant (`"pending"`: its repositories aren't restored yet), or `"empty"`, the agent is made with an empty grant: no access until one is set. The answer then has `"restore": {"creator": "ok"|"none"|"unresolved", "grant": "none"|"pending"|"empty"}`.

### `PUT /api/admin/accounts/:agent/grant` (admin)
`{"grant": {"permissions", "repositories": "all" | ["owner/name", …], "refs"?, "expires_at"?}}` → `200 {"login", "grant"}`: sets a restored agent's grant, once its repositories are back. Only while the agent still has the restore's empty grant (no access): any other grant is set for good, and it's `409` "this agent's grant is set; its creator makes a new agent". The grant is required (`422` for `null`), every repository must exist here and it must lie within its creator's, or it's `422` naming why, and nothing changes. Full credentials only.

### `GET /api/admin/accounts?after=<login>&limit=500` (admin)
Every account (people, agents, organizations) by login: `[{"name", "id", "type", "owner",
"siteAdmin", "revoked", "createdAt"}]`, with `Link: rel="next"` when the page is full.

### `GET /api/admin/repos?after=<name>&limit=500` (admin)
Every repository on the instance, by name, from the directory (what `pnpm backup` pages through):
rows shaped as `GET /api/repos`'s, with `role` `admin`, `updatedAt` the last push, and `refs`,
`openReviews` and `lastPush` empty (each org's or person's own list has them), and `Link:
rel="next"` when the page is full. One D1 query.

### `GET /api/admin/export/accounts?after=<login>&limit=500` (admin)
The same list, from the Registry Durable Object rather than its D1 read copy, for the accounts
backup: a backup must not miss an account the copy lags behind. One call a page.

### `GET /api/admin/accounts/:login` (admin)
One account's profile, for the accounts backup: `{"login", "id", "type", "name", "bio", "owner",
"siteAdmin", "baseRole" (organizations), "rateLimit" (people and agents), "revoked",
"createdAt", "identities"}`. `identities`: a person's linked sign-in identities, `[{"provider",
"issuer", "subject", "email", "createdAt", "lastUsedAt"}]` (empty for agents and organizations).
Never a token, session or secret.

### `POST /api/admin/accounts/:login/identities` (admin)
`{"provider", "issuer", "subject", "email"?, "createdAt"?, "lastUsedAt"?}` → `201 {"status":
"linked"}`, or `200 {"status": "already"}`. Links a sign-in identity to a person as a backup
recorded it, with its times (milliseconds), so they sign in through their provider as before.
`404` if no person has that login; `409` if the identity signs in as another account, or the person
already has as many identities as allowed.

### `PUT /api/admin/orgs/:org/members/:login` (admin)
`{"role": "member"|"owner"}` → `{"login", "role", "restore": true}`. Restores an organization's
member as a backup recorded them: added at once, where the owners' `PUT /api/orgs/:org/members/:login`
invites anyone who isn't the org's or the inviter's own agent (organization invitations, below).
The `member_added` event carries `"restore": true`. `404` for an unknown org or account.

### `PUT /api/admin/repos/:repo/grants/:login` (admin)
`{"role", "refs"?}` → `{"name", "role", "permission", "refs", "restore": true}`. Restores a
repository's collaborator the same way, where `PUT /api/repos/:repo/grants/:login` would invite
them; the `member` event carries `"restore": true`. `pnpm backup restore-all` uses both (docs/BACKUP.md).

### `GET /api/admin/repos/:repo/tree-mirror` (admin)
`{"ref", "built_from", "target", "rows", "bytes_dirs"}`: the Repo DO's tree mirror (the default
branch's directories, kept for `POST …/files`): which commit it describes, and a rebuild in
progress. A repository has one from its first server-side commit.

### `POST /api/admin/pitr` (admin)
`{"object": "repo"|"account"|"registry", "name"?, "at"?: ISO 8601 | "bookmark"?}` → `{"object",
"name", "bookmark", "undo"}`, plus `"packs"` and `"missing_packs"` for a repository. Point-in-time
recovery of one Durable Object to a moment in the last 30 days, or to a bookmark (an earlier
answer's `undo` reverses it). `422` when Cloudflare refuses the moment; in local development
always, since workerd keeps no history. docs/BACKUP.md, "On a bad day".

### `POST /api/users` (admin)
`{"login", "admin"?: bool}`: the same as `POST /api/principals` with `kind: "human"`.

### `POST /api/admin/mirror/sync` (admin)
→ `200 {"pending", "accounts": {"pending", "pruning", "done_at"}}` (v0.1.0 also had `index`, its backfill of the tenants). The call to make after every
deploy (docs/DEPLOY.md): it wakes each D1 writer, applies its migrations and copies one bounded
batch of its rows to the read copy. Repeat until `pending` is 0; until then reads may see a
partial copy. Site administrators with a session or a full-access token; fine-grained tokens
get 403.

Logins follow GitHub's rule.

**Reserved logins.** No account, agent or organization can take these, in any case, so
`/<owner>/<repo>` never collides with the site's own paths and nothing can pass for an identity
the host acts as itself. The source of truth is `RESERVED` in
apps/gateway/src/accounts/names.ts; today it is:

- the API and the UI's top-level pages: `api acceptance-admin settings notifications orgs login
  logout signin signout new explore search admin internal healthz assets _astro r repos agents
  activity reviews pulls issues seen 404 500 favicon.svg favicon.ico robots.txt`;
- GitHub's top-level paths, kept free as the UI grows: `user users organizations dashboard about
  features marketplace sponsors topics trending collections codespaces copilot join sessions
  session password_reset site security contact pricing enterprise apps account stars watching
  gist gists raw releases`;
- identities the host acts as: `github-actions` (CI's job token).

Creating one is refused and says why, in the caller's spelling:
`POST /acceptance/agents`, `POST /api/users` and `POST /api/principals` answer
`400 {"error": "invalid name: \"github-actions\" is reserved"}`, `POST /api/orgs`
`400 {"error": "invalid login: \"settings\" is reserved"}`, and the `/api/v3` agent creates
`422 {"message": "invalid login: \"pulls\" is reserved"}`. Other invalid names keep the plain
`invalid name` / `invalid login`.

**Tokens** look like GitHub's: `ghp_` + 43 characters + the account's login (sessions:
`gho_…`). The login on the end routes the token to its account with no lookup. A job's
`GITHUB_TOKEN` is `ghs_…` (docs/CI.md): signed rather than stored, it acts as `github-actions`
with the write role on its own repository only, capped by the job's `permissions:`. Its calls are rate-limited per job, 1,000 an hour (*Rate limits*). It is
accepted as Bearer, `token`, or Basic with any username, and refused (401) once the job has
finished. On account endpoints such as `/user` it is refused.

### `POST /api/principals/:name/token` (admin, or the principal itself)
Rotate: → `201 {"name", "token"}`. The old token stops working at once and the principal's
sessions end. Also restores a revoked principal.

### `DELETE /api/principals/:name/token` (admin)
Revoke: `204`. No token works for `:name` and its sessions end; its name, grants and history
stay (the log still attributes its past updates). `GET /api/agents` shows `"revoked": true`.
The agents it made, and theirs, are revoked too, as with `DELETE /api/v3/user/agents/:login`.

### Signing in with a provider (docs/SIGNIN.md)
People sign in with GitHub, Google or the instance's OIDC provider through browser redirects
(`POST /signin/<github|google|oidc>`, `GET /signin/<provider>/callback`, `POST /signin/join`),
which end in the same `githost_session` cookie as `POST /api/session`. The API around them:

- `GET /api/instance` (also `GET /api/signin`; no credential) → `{"name", "join":
  "open"|"domains"|"invite", "providers": [{"id", "name"}], "claim": bool, "plans"}`: what the
  instance calls itself, who may join (never the domain list), the enabled providers, whether the
  first-admin claim is still open, and its plans as the public front page shows them: `null` unless
  the operator configured `PLANS`, else `[{"id", "label", "price", "description", "limits":
  {"ciMinutes", "storage", "repositories", "agents"}}]` in the operator's order (a missing limit is
  unlimited; Stripe ids never appear). Limited per address like any anonymous call.
- `GET /api/me/identities` (people) → `[{"provider", "providerName", "issuer", "subject", "email",
  "createdAt", "lastUsedAt", "enabled"}]`: the signed-in person's linked identities.
- `DELETE /api/me/identities/:provider/:subject` → `204`; `409` for the last one still usable.
- `GET /api/admin/signin` (admin) → `{"name", "join", "domains", "verifiedEmail", "claimed",
  "invites": [{"email", "invitedBy", "createdAt", "usedBy", "usedAt"}], "providers"}`.
- `PUT /api/admin/signin` (admin) `{"join", "domains"?: [...], "verifiedEmail"?: bool}`: the
  join policy (`verifiedEmail`: under `open`, only accounts with a provider-verified email; left
  out, it keeps its current value).
- `PUT /api/admin/instance` (admin) `{"name"}`: 1 to 60 characters; default `githost`.
- `POST /api/admin/signin/invites` (admin) `{"email"}` → `201`; `DELETE
  /api/admin/signin/invites/:email` → `204`. A restore also gives `"invitedBy"`, `"createdAt"`,
  `"usedBy"` and `"usedAt"`, as `GET /api/admin/signin` listed them.

## Organizations and teams

Organizations own repositories and have **members** (`member` or `owner`), **teams**, and a
**base role** (`none`, `read`, `write`, `admin`) every member gets on every org repository.
Org owners are admins of all of them. The built-in org `acceptance` owns the acceptance
agents and repositories; its base role is `none`.

| Endpoint | Who | |
|---|---|---|
| `POST /api/orgs` `{"login", "baseRole"?, "owners"?: [login]}` | any person (becomes owner), admins (name at most 2 owners, who are invited to own it; add more with `PUT …/members/:login`) | `201 {"login", "id", "baseRole", "owners", "invited"}` |
| `GET /api/orgs/:org` | anyone; members also see `baseRole`, `role`, `teams` | |
| `PATCH /api/orgs/:org` `{"baseRole"}` | owners | |
| `GET /api/orgs/:org/members?after=&limit=` | members | `[{"login", "role"}]` |
| `PUT /api/orgs/:org/members/:login` `{"role": "member"\|"owner"}`, `DELETE` | owners | users and agents can be members |
| `GET/POST /api/orgs/:org/teams` `{"name", "slug"?}` | members / owners | `[{"slug", "name", "members"}]` |
| `DELETE /api/orgs/:org/teams/:slug` | owners | Its members and repository grants go with it. Teams have ids that are never reused, so a team made later under the same slug starts with no grants. |
| `GET /api/orgs/:org/teams/:slug/members`, `PUT`/`DELETE …/members/:login` | members / owners | members of the org only |
| `GET /api/orgs/:org/teams/:slug/repos?after=&limit=` | members | `[{"repo": "owner/name", "role"}]`, by name |

**When membership changes take effect.** Adding a member, a team member or a base role works at
once: a refused request asks the organization again before it refuses. Removals (a member, a
team member, a team, a lowered base role) take effect on the organization's repositories within
60 seconds, because each repository keeps the organization's answer about a person for up to a
minute. Revoking a token or an account takes effect at once. Reading the repository itself
(`GET /api/v3/repos/:owner/:repo`, `GET /api/repos/:owner%2F:name`) always asks the organization,
so its `permissions` (and `permission`) say where the caller stands now.

## Fine-grained tokens

Narrow, expiring, revocable credentials (GitHub has no REST API for these; these paths are
ours, under the GitHub-shaped `/api/v3`, with `{"message"}` errors). Managing tokens needs a
session or a full-access token.

- `GET /api/v3/user/tokens` → `[{"id", "name", "full_access", "permissions", "repositories",
  "refs", "expires_at", "last_used_at", "revoked_at", "created_at"}]` (never the secret).
- `POST /api/v3/user/tokens` `{"name", "permissions": {"contents": "write", "issues": "read",
  …}, "repositories": "all" | ["owner/name", …], "refs"?: [pattern], "expires_at"?: ISO}` →
  `201` the token, with `"token"` shown once. Permissions: `contents`, `issues`,
  `pull_requests`, `checks`, `actions`, `repository_hooks`, `administration`, `metadata`.
  People's tokens expire in 90 days by default, at most a year; an agent's may not expire
  (`"expires_at": null`). `refs` narrows pushes further (an agent on `refs/heads/bot/**`).
- `DELETE /api/v3/user/tokens/:id` → `204`; the token stops working on the next request. A revoked or expired token stays in the list for 90 days after it ended, then it's deleted (docs/RETENTION.md).
- `GET/POST /api/v3/users/:agent/tokens`, `DELETE …/:id`: the same for an agent, by its owner
  (or the owners of the org that owns it, or an administrator).

A token never exceeds its account: what it may do is the account's role **and** the token's
permissions, repositories and refs. A repository the token isn't granted answers 404; a
missing permission answers 403 with a hint naming it.

## Your profile, and agents you own

People and organizations own agents (Bot accounts). Like the token paths, these are ours,
under `/api/v3`, with `{"message"}` errors. Changing them needs a session or a full-access token.

- `PATCH /api/v3/user` `{"name"?, "bio"?}` (at most 255 and 160 characters) → the User, as
  `GET /api/v3/user` shows it (with `bio`).
- `GET /api/v3/user/agents?per_page=&after=` → `[Agent]` by login. An owner has at most 10,000
  (a guard against runaway minting, not a budget); `Link: rel="next"` continues `after` the
  page's last login, so every page is one bounded read however many there are.
  Each Agent in a list also has `repos_count` (repositories it holds a direct grant on),
  `pushed_at` (ISO 8601, its last push or proposed change anywhere: a ref update, or a pull request it opened or pushed a revision to; or `null`) and
  `last_active_at` (its latest event of any kind in the activity feed: a push, a comment, a review…;
  `null` when it has none in the feed's 90 days). It counts what the agent did (events it caused),
  not what it read: reads aren't recorded. All three come from the index in one call per
  page, so they lag a write briefly.
- `POST /api/v3/user/agents` `{"login", "name"?}` → `201 Agent`. `422` for an invalid,
  reserved or taken login, or past 10,000.
- `DELETE /api/v3/user/agents/:login` → `204`: **revoke**. Every token and session ends, and
  the agent stays revoked: git and the API answer `401` for it, and minting it a token answers
  `409 "agent revoked"`. Its name, grants and history stay.
  **Everything below it is revoked too:** the agents it made, theirs, and so on. Up to 8 of them
  stop before the `204` (a small tree is stopped by the time you see the answer); the rest stop a
  page at a time on each agent's own schedule, every level at once, typically within seconds
  whatever the tree's width (a 20×2 tree locally: about a second). While it runs, `GET
  /api/v3/users/:login` shows `cascade: {"kind": "revoke", "started_at", "remaining"}`
  (`remaining`: its own agents not yet reached), `null` after. Restoring an agent brings back
  that agent only; the agents below it stay revoked until each is restored.
- `POST /api/v3/user/agents/:login/restore` → `Agent`. It may authenticate again, with new
  tokens; old ones stay ended.
- `/api/v3/orgs/:org/agents` and the same paths below it: the org's agents, managed by its
  owners. Members may list them; anyone else gets `404`. The built-in `acceptance` org has
  no list (its agents come from `POST /acceptance/agents`).

Agent: `{"login", "id", "type": "Bot", "name", "agent_owner": {"login", "type"}, "creator",
"created_at", "revoked", "html_url"}`; in lists, also `"repos_count"` and `"pushed_at"`. Mint an agent's tokens with
`POST /api/v3/users/:agent/tokens` (above). Revoking and restoring emit `account` events
(`revoked`, `restored`).

### Agents that make agents

An agent's **creator** is whoever made it: a person, an org's owner (for an org's agent), or
another agent. Its **chain** is its creator, its creator's creator, and so on up to a person (at
most 8). `agent_owner` stays the namespace and billing root: an agent's agents have its owner.

- **An agent makes one** with `POST /api/v3/user/agents` `{"login", "name"?, "grant"}`, with its
  own full-access token. The `grant` is required, and is what the new agent may do at most:
  `{"permissions": {<permission>: "read"|"write"}, "repositories": "all" | ["owner/name", …≤100],
  "refs"?: [pattern, …≤20], "expires_at"?: ISO 8601}`, the fine-grained token's shape. It must lie
  within the creator's own grant: a wider permission, another repository, a ref outside the
  creator's patterns or a later expiry is `422 "the grant exceeds this agent's own: …"`, naming
  the excess. A person (or org owner) may give a grant too; without one, the agent does what its
  roles allow. The `201 Agent` also has `chain` `[{"login", "id", "type"}]` and `grant`.
  An agent's `GET /api/v3/user/agents` lists the agents it made.
- **Roles narrow, never widen.** On every request an agent acts with the lowest of its own role and
  each of its chain's roles on that repository (a site administrator's reach doesn't count for
  its agents), then within its grant (outside the grant's repositories: `404`; a permission
  outside it: `403 "outside this agent's grant: …"`). What it lists matches: `/user/repos`,
  `GET /api/repos`, repository search and the activity feeds show an agent only the repositories
  in its grant. Nothing is silent: a refusal the chain
  causes says `"limited to what <login> can do (<role> here)"`, and in the collaborators list a
  Bot has `limited_by`: `{"login", "role_name"}` (the lowest link, `role_name` null for no
  access), or `null` when its chain takes nothing away. Each link's role is read live, so a
  change to an ancestor's role applies at the agent's next request (org membership within 60 s,
  as everywhere). `GET /api/v3/repos/:owner/:repo/collaborators/:user/permission` reports an
  agent's capped role (the one it acts with) and the same `limited_by`. **Listings show reach,
  not the cap:** an agent's repository lists (`/user/repos`, `/api/repos`, search's scope) show
  what its own roles reach; the cap applies when it acts, with a `403` naming whom it's limited by.
  CI's approval for a fork's pull request caps an agent author the same way (its ancestors'
  direct grants only: an ancestor who writes only through an org or a team holds the run).
- **`GET /api/v3/users/:agent`** also has `creator` (`{"login", "id"}` or null) and `chain`; to
  the agent itself, its chain, its owner and site administrators, `grant` too, and `narrowed`:
  `[{"repository", "was", "now", "limited_by", "at"}]`, where its chain took away a role it held
  (at most 100, newest first).
- **Agents from before:** a person's agent gets the person as creator and chain. Its alarm then
  walks the repositories it reaches (8 per alarm) and records in `narrowed` where its person's
  role is lower; the person gets one notice listing what narrowed. An org's agent from before
  stays a root (no creator), as do the acceptance interface's agents.
- **The author rule goes by chain:** an agent whose chain includes a pull request's author can't
  approve it, as the author and the author's own agents can't.
- Tokens: an agent's ancestors may manage its tokens, as its owner may.

### When an org agent's creator leaves the org

An org's agent does at most what its creator can, so when the member who made it leaves the org it
can do nothing there, at once. It is never silent:
- `GET /api/v3/users/:agent` shows `stopped: {"reason": "creator_left", "org"}` (`null`
  otherwise), within seconds of the removal, and its page says so;
- its refusals say `"its creator left <org>; an org owner can adopt it (POST
  /api/v3/users/<agent>/adopt)"`;
- the org's owners get one notice listing the agents that stopped.
`stopped` clears when an org owner adopts it, or when its creator rejoins the org.

### Adopting an agent

`POST /api/v3/users/:agent/adopt` (no body) makes the caller the agent's creator: its owner, or an
owner of the org that owns it. Its chain becomes `[caller]`; the chains of the agents below it
follow within seconds. Its grant stays, and a revoke of its old creator no longer reaches it.
Adopting a revoked agent doesn't restore it: restoring is separate (`POST …/agents/:login/restore`). This
is the way back for an org's agent whose creator left the org. → `200` Agent, with `creator` and
`chain`; again, nothing changes. `403` for anyone else, or an agent with no owner who could adopt
it; `409` for a retired agent. At most 6 subrequests.

### Retiring an agent

`POST /api/v3/users/:agent/retire` ends one agent for good and moves what it held up to its
creator. Its creator, anyone in its chain, its owner, an owner of the org that owns it, or a site
administrator may retire it (a session or a full-access token; anyone else: `403`; not an agent:
`404`).

- **At once:** every token and session of the agent ends (git and the API answer `401`), and it is
  marked `retired_at`. It stays retired: `…/restore` answers `404`, and its login is never freed,
  so its history keeps its name. The answer is `202` with the Agent, `retired_at` and `cascade`;
  retiring it again answers `200` and changes nothing.
- **Then, a page at a time** (on the agent's own schedule, typically within seconds), shown on
  `GET /api/v3/users/:agent` as `cascade: {"kind": "retire", "started_at", "remaining": {"phase",
  "children_moved", "items_handed"}}` until it's done (`null` after):
  - the agents it made move up to its creator, with their chains re-stored, and keep working, each
    within its own grant. To stop them too, revoke them;
  - its open work, from its own involvement index (`involves:` search), goes to its creator:
    assignments and review requests move to the creator, and a pull request it authored keeps its
    author and gains the creator as assignee. Auto-merge it enabled is turned off (`auto_merge_disabled`,
    reason `enabler retired`); a pull request already in a merge queue stays there. Each event
    carries `handed_from`, and the creator is notified of each (reasons `assign`,
    `review_requested`), even when it's the one retiring the agent. Closed items stay as they were.
    Only where the creator reaches: an assignment needs read on the repository, a review request
    write (its own role, capped by its chain, within its grant). Where it can't, the retired agent
    is removed and nobody is added;
  - the creator gets one notice: "<agent> was retired: N open items were handed to you", and "M
    items in repositories you can't reach were left unassigned", naming none of them.
- **Later @mentions** of a retired agent notify its nearest active ancestor (up its chain, past
  any retired or revoked ones) instead, with reason `mention` and `retired_mention: {"login"}` on
  the thread.
- An org's agent from before V2 has no creator: what it held goes to the person retiring it.

## Billing (only where the operator turned it on)

On an instance that runs paid plans with Stripe (docs/DEPLOY.md "Billing with Stripe"), an
account's owner manages its plan here. Everywhere else these routes answer 404. `:login` is a
person (only that person) or an organization (only its owners). The caller must be signed in, or
use a full-access token. Agents and fine-grained tokens get 403: paying is a person's act. Anyone
else gets 404.

- `GET /api/billing/accounts/:login`: `{plan, plans: [{name, label, price, description, purchasable}],
  hasCustomer, subscription: {status, plan, cancelAtPeriodEnd, currentPeriodEnd} | null,
  paymentFailedAt}`. `plan` is the plan in force. `subscription` is Stripe's latest word on it
  (`currentPeriodEnd` in Unix seconds, as Stripe gives it).
- `POST /api/billing/accounts/:login/checkout` `{plan}` → 201 `{url}`: a Stripe Checkout Session for
  that plan. Send the person to `url`. Stripe returns them to the page they came from (Plan settings, or the org's settings) with
  `?checkout=done` or `?checkout=canceled`. 422 for a plan that isn't sold. 409 if the account
  already has a subscription (change it in the portal).
- `POST /api/billing/accounts/:login/portal` → 201 `{url}`: a Stripe customer portal session. 409
  before the account's first Checkout.
- `POST /api/billing/webhook`: Stripe's events, signed. It takes no GitHost credential.
  Responses: 400 for a bad signature, 200 for everything else, with `{received, outcome}`, where
  `outcome` is `queued`, `duplicate`, `ignored` or `refused`.

The plan changes asynchronously: a webhook is applied by the account's queue a moment after
Stripe's delivery is answered, so after Checkout the billing page may show the old plan for a
second or two.

## Repositories

### `GET /api/repos?after=<name>&limit=500`
Repositories the caller holds a role on, by name:
`[{"name", "role": "reader"|"writer"|"admin", "defaultBranch": string|null, "createdAt",
"updatedAt": number|null, "lastPush": {"agent", "ref", "at"}|null, "refs", "openReviews"}]`.
`refs` doesn't count pull request heads; `openReviews` counts pull requests open or approved
(the field keeps its old name). Repositories you hold a role on, across your orgs; site
administrators and the administrator token get the built-in `acceptance` org's. Every repository
on the instance is `GET /api/admin/repos`.

Pages hold at most 500 (`limit` lowers it). A full page carries `Link: <…?after=<name>>;
rel="next"`; follow it for the rest. (Every cross-repository view in this API is served from
one index, fed by events (see "Consistency" under the feed), so its cost doesn't grow with the number of repositories. `/api/*` and the UI
enforce the per-invocation subrequest budget in every mode; responses carry
`x-githost-subrequests`, and UI pages also `x-githost-web-subrequests`, the web Worker's own.)

### `POST /api/repos` (admins anywhere; people under their own login; org owners in the org)
`{"name", "owner"?: login (default "acceptance"), "visibility"?: "private"|"public",
"writers"?: [name | {"name", "refs": [pattern]}], "readers"?: [name], "collaborators"?:
[{"login", "role", "refs"?}], "protected"?: [pattern]}` → `201 {"name", "full_name",
"owner", "id", "visibility", "url"}`. With the default owner it is the same as
`POST /acceptance/repos`, plus ref scoping and protection. Its grants are added at once, so
they may name only agents the creator or the owner owns (a site admin: also agents with no owner);
anyone else is 422, to be invited once the repository exists (see "Repository invitations"). A
site admin's repository in `acceptance` is the acceptance endpoint's, and its grants are direct.

### `GET /api/repos/:repo`
`{"name", "full_name", "owner", "id", "visibility", "url", "role", "permission", "permissions",
"defaultBranch", "createdAt", "protected": [pattern], "grants": [{"name", "kind", "role",
"permission", "refs": [pattern]|null}], "teams": [{"slug", "role"}], "record": bool}`

`record` is true when the repository has a record summary (`.githost/` on its default branch; see
"The record summary").

### `PATCH /api/repos/:repo` (repository admins)
`{"visibility": "private"|"public"}`. Anyone, even without credentials, reads a public
repository (git and API); only grants write. Acceptance repositories stay private.

### `DELETE /api/repos/:repo` (repository admins; tokens need `administration: write`)
`204`. The repository answers 404 at once and its name is free; one made later under the same
name starts empty. Everything stored under its id (packs, release assets, import uploads, search
segments, CI logs and artifacts) is deleted after the usual 15-minute grace, so a fetch in
progress finishes; up to 1000 objects per alarm run. In a fork network its packs are released
to the network instead: those a fork still lists stay, and the forks keep working. Acceptance repositories can't be deleted (`422`). If the repository's events haven't all been sent yet (the queue refused them), the answer is `503` with `Retry-After`, and nothing is deleted.

### `PUT /api/repos/:repo/teams/:slug` (repository admins; org repositories)
`{"role"}` grants a team of the owning org a role; `DELETE` removes it. `404` if the org has no
such team.

`permission` is the caller's role in the five-role model (`read`, `triage`, `write`,
`maintain`, `admin`); `role` is the same mapped onto the older three names (read and triage
are `reader`, write and maintain `writer`). `permissions` is the same as GitHub's object,
`{pull, triage, push, maintain, admin}`, each true at and below the caller's role.

### `PUT /api/repos/:repo/grants/:name` (repository admins)
`{"role": "read"|"triage"|"write"|"maintain"|"admin" (or "reader"|"writer"), "refs"?: [pattern]|null}` → `200 grant` when added
at once, or `201 {"name", "invitation"}` when invited, by the same rule as the PUT collaborator
of `/api/v3` (see "Repository invitations"). `DELETE` removes it (`204`).

### `PUT /api/repos/:repo/protected` (maintainers and admins)
`{"patterns": [pattern]}` → `200 {"patterns"}`. Default: none. Each pattern has a branch
protection rule (below). A pattern that was never configured has the **migrated rule**, which is
today's behaviour: a pull request, 1 approval of the current head, stale approvals dismissed,
the merger one of the approvers, admins included. Replacing the list drops the rules of the
patterns it leaves out, and keeps the rest.

### Export and restore: `/api/repos/:repo/export`, `/api/repos/:repo/restore` (repository admins)
A whole repository, out and back in bounded pieces. `pnpm backup` drives these (`scripts/backup.ts`), and `docs/BACKUP.md` describes the format and what a restore keeps.
- `POST …/export` → `201` manifest: `{format, id, repo, exported_at, migrations, r2_layout, tables: [{name, columns, rows}], packs: [{key, r2, bytes, objects}], prefixes, not_exported}`. The repository's tables are snapshotted in one transaction, and the snapshot is kept for a day.
- `GET …/export/:id/tables/:table?after=<n>` → `{columns, rows, next}`, at most 4 MiB of rows. Pass `next` as `after` until it's `null`.
- `GET …/export/:id/objects?prefix=<i>&cursor=` → `{objects: [{path, size}], cursor}`, the R2 objects under `prefixes[i]`, 1,000 at a time.
- `GET …/export/:id/object?path=<path>` → the bytes of a pack (`packs/{key}/…`) or an object.
- `DELETE …/export/:id` → `204`.
- `POST …/restore` `{manifest}` → `201 {id}`. The repository must be empty. An export from a newer GitHost answers `422`.
- `POST …/restore/:id/tables/:table` `{columns, rows}` → `{staged}`, at most 8 MiB per request.
- `PUT …/restore/:id/object?path=` with the bytes (at most 64 MiB), or in parts: `POST …/restore/:id/uploads?path=` → `{upload, partSize}`, then `PUT …/uploads/:upload/parts/:n?path=` → `{partNumber, etag}`, then `POST …/uploads/:upload/complete?path=` `{parts}`.
- `POST …/restore/:id/commit` → `{rows}`. Replaces the repository's tables with the export's in one transaction.

### Branch protection (GitHub's shapes; under `/api/repos/:repo` and `/api/v3/repos/:owner/:name`)
- `GET|PUT|DELETE …/branches/{branch}/protection` (maintainers and admins). `{branch}` may be
  a branch or a pattern (`release/*`, URL-encoded or not). GET returns the rule written for
  that exact pattern, else the one that applies to the branch, else `404 Branch not protected`.
  PUT takes GitHub's body: `required_pull_request_reviews` (`required_approving_review_count`
  0–6, `dismiss_stale_reviews`, `require_last_push_approval`, `require_code_owner_reviews`,
  `bypass_pull_request_allowances.users|apps`, and ours, `require_merger_approval`),
  `required_status_checks` (`strict`, `contexts` and/or `checks: [{context, app_id}]`),
  `enforce_admins`, `required_linear_history`, `allow_force_pushes`, `allow_deletions`,
  `lock_branch`, `required_conversation_resolution`. An absent field means null or false.
  Non-empty `restrictions` and `dismissal_restrictions` are refused with 422; use ref-scoped
  grants instead. PUT adds the pattern to `protected`; DELETE removes it (`204`). The response
  is GitHub's protection object plus `pattern`, `migrated`, `updated_by` and `updated_at`.
  Each change emits `branch_protection_rule.created|edited|deleted`.
- `GET …/rules/branches/{branch}` (anyone who can read): the rules that apply to a branch, as
  GitHub's rule objects (`pull_request`, `required_status_checks`, `non_fast_forward`,
  `deletion`, `required_linear_history`, `update` for a locked branch), each with its
  `pattern`; `[]` if unprotected. Ask this before pushing.
- **A required check's source** is GitHub's `app_id` on `checks` (`integration_id` in the
  `required_status_checks` rule of `GET …/rules/branches/{branch}`). `15368`, GitHub Actions'
  id, means GitHost's runner: only the check run GitHost's runner made for a workflow job of
  that name counts. Its `app.id` is 15368, it carries the job's run, and only the runner can
  change it. A check run or commit status posted through the API is *reported*: it is shown,
  with who posted it, and doesn't count. That includes a check run a workflow step posts with
  its `GITHUB_TOKEN`. `null` (or absent, or -1, or a name in the legacy `contexts` list) means
  any source, which was the only behavior before 15368, and is still the default for API
  callers. Any other id is refused with 422: GitHost has no other apps. To require one agent's
  report, name a context only that agent posts. When only a report exists for a context whose
  rule wants 15368, the merge is blocked by `required_check_source`, whose hint names the
  context and its reporter. The merge queue applies the same rule to a group's checks. Use
  15368 for a check your workflow runs (`gate.yml`'s `gate`), so that nobody can post it.
- The most specific matching pattern wins: no wildcards first, then more literal characters.
- **Merges** (`PUT …/pulls/:n/merge`) follow the
  rule: approvals of the current head (or of any revision, when `dismiss_stale_reviews` is off;
  the last pusher's own approval doesn't count with `require_last_push_approval`), no
  outstanding change requests, every review conversation resolved when
  `required_conversation_resolution` (any revision, outdated threads too), required checks passing at the head, the head containing the
  base's tip when `strict`, the merger an approver when `require_merger_approval`, and no
  `lock_branch`. `bypass_pull_request_allowances` users skip the review requirements;
  repository admins skip everything (except lock, draft and conflicts) when `enforce_admins` is
  off. A refused merge is `405` with `merge_blockers`. `GET …/pulls/:n` shows the same as
  `merge_blockers: [{rule, reason, hint, scope: "pull"|"you"}]` (scope `you`: only the caller is
  blocked, e.g. the author) and `mergeable_state`: `draft`, `dirty` (conflicts), `blocked`,
  `behind` (strict, head lacks the base tip), `unstable` (non-required checks failing),
  `clean` or `unknown`.
- **Pushes** to a ref under a rule: refused if it requires pull requests, unless the pusher is
  in its bypass list (or an admin with `enforce_admins` off); deletions need
  `allow_deletions`, for everyone (admins and bypass actors included, as on GitHub); `lock_branch` refuses everything; force pushes need `allow_force_pushes`;
  `required_linear_history` refuses merge commits. Bypass never widens a token's or an
  agent's ref scope. A bypass push is logged with `reason: "bypass"` in
  `GET /api/repos/:repo/log`. A rule without `required_pull_request_reviews` allows direct
  pushes.

**Ref patterns** match full ref names. `*` matches within one path component, `**` across
components: `refs/heads/agents/alice/**`, `refs/heads/main`, `refs/tags/v*`. A short pattern
without `refs/` is taken as a branch: `main` = `refs/heads/main`.

### Roles and scoping

Every repository endpoint and git itself ask one function, `can(subject, repo, action, ref?)`
(`apps/gateway/src/auth/can.ts`), with the action table in `auth/actions.ts`: roles are
`read < triage < write < maintain < admin`, and today's grants map `reader` to `read` and
`writer` to `write`. What each old role allows:

- **Outsider** (no grant): every repo endpoint answers 404; git answers 403/404.
- **Reader**: reads everything in the repo; can comment on pull requests; cannot push,
  approve or request changes.
- **Writer**: also pushes. A writer grant with `refs` may only create, update or delete refs
  matching one of its patterns; refs outside are refused per ref (`[remote rejected] … (not
  permitted)`). Any writer may open pull requests (`refs/for/*`) against any branch.
- **Protected refs** (matching a `protected` pattern) are refused to every direct push,
  including admins'; they change only by merging a pull request, unless their branch protection
  rule says otherwise (bypass list, no pull request required; see "Branch protection").
- **Approvals and merges**: a writer whose patterns permit the pull request's base, or an
  admin (or admin human), other than the pull request's author.

## Refs, log, history and content

### `GET /api/repos/:repo/refs`
`[{"name", "oid", "peeled": string|null, "protected": bool, "viewerCanPush": bool, "pull"?: number}]`: branches,
tags and other refs. Pull request heads aren't listed (git fetches them as `refs/pull/<n>/head`;
`GET …/pulls` lists the pull requests), but a branch whose tip is a pull request's head (open,
closed or merged) carries that pull request's `pull` number (the newest, if several). `viewerCanPush` is whether a direct push by the caller to that ref would be
accepted (`can(contents:write, ref)`: role, ref scope and protection); false on protected refs
even for admins.

### `GET /api/repos/:repo/log?limit=50&before=<seq>`
The attributed ref-update log, newest first:
`[{"seq", "agent", "kind": "agent"|"human"|"admin", "ref", "old", "new", "at",
"reason": "push"|"merge"|"pull_request"|"suggestion"|"release"|"fork"|"bypass", "pull_request"?}]`.
`agent` is the authenticated principal that made the update (for merges, the approver who
merged), whatever the commits claim. A pull request's head moving (opened, or a new revision)
is `reason: "pull_request"` with `ref` `refs/pull/<n>/head` and `pull_request` its number
(before 0.1.0 these rows said `refs/reviews/<n>` and `review`; the acceptance log still records
the internal ref unchanged). Page with
`before=<smallest seq seen>`.

### `GET /api/repos/:repo/commits?ref=<ref|oid>&limit=50&after=<oid>`
Commit history from `ref` (default: the default branch), first-parent-agnostic, newest first
by commit time. `after` continues a page from the last oid returned (exclusive).
`[{"oid", "parents": [oid], "author": {"name", "email", "at"}, "committer": {…},
"message", "pushedBy": {"agent", "at", "seq"}|null}]`. `pushedBy` is the push or merge that
brought the commit into the repository, recorded for every commit in each accepted pack, not
only the tips. `seq` is that push's entry in the ref log, or null for a push that opened a
review. Commits from before this was recorded fall back to the first ref update to them. A
request reads at most 100,000 commits (what `after` skips included) in at most 10 s: past
either it answers 422 `{"error": "Timeout: listing this page of history took too long to compute
(…). Start nearer: …", "cap": "time"|"commits", "commitsTraversed", "ms"}`. Page from an older
`ref` (a commit id) instead of paging very deep with `after`.

### `GET /api/repos/:repo/commits?ref=<ref|oid>&path=<path>&limit=50&cursor=<cursor>`
History of a file or directory: the same commit objects, newest first, listing a commit when
`path`'s entry differs from every parent's (git's default history simplification: when it
matches a parent, only that parent's line is followed, as `git log -- <path>`). Renames aren't
followed. Each request walks at most 20,000 commits. When there is more, the response has a
`Link: <…&cursor=…>; rel="next"` header: follow it. A page can be short, or even empty, and
still have a next link, when the walk stopped at the cap before filling it.

### `GET /api/repos/:repo/commits/:oid`
The commit, plus `"files": [diff file]` against its first parent (root commits: against the
empty tree, at most 300 files), `"stats": {"additions", "deletions", "total"}`,
`"filesTruncated": bool`, `"totalFiles"`.

### `GET /api/repos/:repo/compare?base=<ref|oid>&head=<ref|oid>&page=1&per_page=250`
`{"base", "head", "baseRef", "headRef", "mergeBase": oid|null, "status": "identical"|"ahead"|
"behind"|"diverged", "aheadBy", "behindBy", "countsCapped": bool, "totalCommits", "page",
"perPage", "commits": [commit], "files": [diff file]|null, "filesTruncated": bool,
"totalFiles"}`. `commits` are the commits in `head` not in `base`, oldest first, one page of at
most 250 (as GitHub). `files` are the changes from the merge base to `head`, sorted by path:
at most 300, on page 1 only (`null` on later pages). `aheadBy` and `behindBy` stop counting at
100,000 (`countsCapped`). The walks behind a compare (merge base, both counts) read at most
300,000 commits in at most 10 s: past either, 422 `{"error": "Timeout: comparing <base>...<head>
took too long to compute (…). Compare commits closer together, …", "cap", "commitsTraversed",
"ms"}` (the v3 compare answers the same message as a 422).

**Diff file**: `{"path", "oldPath": string|null, "status": "added"|"modified"|"deleted"|
"renamed"|"copied", "additions", "deletions", "changes", "binary": bool, "patch": string|null,
"sha": blob oid}`. `patch` is a unified diff (hunks only, no headers); omitted (`null`) for
binary files and when the diff exceeds 1 MB. Pull requests (collab) carry the same shape.

**Highlighting** (`hl=1` on this compare; not on the v3 compare): a diff file may also carry
`"hl": [line | null]`, one entry per line of `patch` (split on `\n`, without the final empty
line), where `line` is `[[class, text], …]`: `class` is one of the highlighter's token classes
(`t-c` comment, `t-s` string, `t-k` keyword, `t-n` number or constant, `t-f` function, `t-t`
type, `t-g` tag, `t-a` attribute, `t-v` variable, `t-p` punctuation, `t-d`/`t-i` diff, `t-h`
heading) or `""` for plain, and the texts concatenate to the line without its `+`, `-` or ` `
marker. Hunk headers, `\ No newline` lines, and lines whose side wasn't highlighted are `null`;
a file with no highlighted line has no `hl`. The tokens are data, not HTML: render the text
escaped. A side is highlighted when its blob is at most 128 KiB and in a known language; a
compare highlights at most 512 KiB of blobs not already cached (cached blobs are free), and the
rest stay plain. Line numbers come from `patch`, never from `hl`.

### `GET /api/repos/:repo/blame?ref=<ref|oid>&path=<file>&ranges=<a-b,c-d>`
Who last changed each line of `path` at `ref`: `{"ref", "commit", "path", "lines",
"ranges": [{"start", "lines", "commit", "origStart", "origPath"}], "commits": {oid: commit},
"cached": bool, "stats": {"commitsTraversed", "blobsDiffed", "ms"}}`. Every line (or every
line of `ranges`, 1-based and inclusive) is in exactly one range. `origStart` and `origPath`
are where the lines were in `commit`, following renames. Each commit appears once in
`commits`. Results are cached by (commit, path, ranges), so a repeat costs nothing in the
engine. Each commit carries `account`: `{"login", "type": "User"|"Bot"}` where its author email
is this host's noreply address for an account, else null (a claim, as on GitHub; who pushed is
the verified fact). 404 if `path` isn't a file at `ref`. Blame is capped, as GitHub times blame
out: past 10 s or 50,000 commits of history it stops and answers 422 `{"error": "Timeout: blame
of <path> took too long to compute (<which cap>). Narrow it: …", "cap": "time"|"commits",
"commitsTraversed", "ms"}`. A range of lines (`ranges`) or an older starting commit (`ref`)
walks less.

### `GET /api/repos/:repo/tags?page=1&per_page=30`
A page of tags (at most 100), newest commit first (by the peeled commit's time, then name):
`{"total", "page", "perPage", "tags": [{"name", "oid", "author": {"name", "email", "at"},
"committedAt", "release"}]}`. `oid` is the tag's commit (annotated tags peeled). `release` is the
tag's published release, `{"id", "name", "prerelease"}`, else null. `Link: …; rel="next"` while
there are more. Fixed cost: Repo state, one engine call, one Repo query for the page's releases.

### `GET /api/repos/:repo/branches?page=1&per_page=30`
A page of branches (at most 100), the default first, then by tip commit time, newest first:
`{"default", "total", "page", "perPage", "branches": [{"name", "oid", "default", "protected",
"author": {"name", "email", "at"}, "committedAt", "account", "ahead", "behind", "countsCapped",
"pull"}]}`. `ahead` and `behind` count commits against the default branch's tip (null without a
default); each count stops at 1000, and `countsCapped` says one did. `protected` says pushes to it
need review. `account` is as in blame. `pull` is the open pull request from the branch,
`{"number", "title", "state", "draft"}`, among the 100 most recently updated open ones, else
null. `Link: <…?page=n+1&per_page=…>; rel="next"` while there are more. A fixed cost whatever the
number of branches: Repo state, one engine call, one Repo query for open pull requests, and one
Registry lookup when an author email is a noreply address. A repository has at most 100 000
branches listed.

### `GET /api/repos/:repo/readme?ref=<ref|oid>&path=<dir|file>`
The README of `path` (default the root), rendered: `{"ref", "commit", "path", "name", "oid",
"size", "markup": "markdown"|"text", "html", "truncated"}`. The pick follows GitHub: `README.md`
(any case, any Markdown extension) first, then `README`, `README.txt` and other `README.*`,
which render as `<pre>` text. Markdown is CommonMark with tables, strikethrough, task lists and
footnotes, sanitized (no scripts, styles, event handlers or unknown schemes). Heading ids and
`#fragment` links carry GitHub's `user-content-` prefix. Relative links point at this host's
pages at `ref` (`/r/<repo>/blob?…` for files, `/r/<repo>/tree?…` for directories) and relative
images at `raw`. Source past 512 KiB is cut (`truncated: true`). 404 `README not found` when the
directory has none. `path` may also name a Markdown file (`.md`, `.markdown`, `.mdown`, `.mkdn`,
`.mkd`, any case), which renders the same way, its relative links resolved from its own directory:
how a file page shows Markdown. Any other file is a 422. (The v3 `readme` stays directory-only, as
on GitHub.)

### `GET /api/repos/:repo/archive/<ref>.tar.gz` and `…/archive/<ref>.zip`
The tree at `ref` as an archive, every path under `<repo>-<ref>/` (a commit id is shortened
to 7 hex; a ref with `/` in it is written `%2F`). `content-disposition: attachment`. The engine
builds it once per (tree, prefix) and stores it in R2 for at least 12 hours.
`x-githost-archive-cached: true` says this one was reused.

### `GET /api/repos/:repo/tree?ref=<ref|oid>&path=<dir>&recursive=0|1&limit=<n>`
`{"ref", "commit": oid, "path", "entries": [{"name", "path", "type": "tree"|"blob"|"commit",
"mode": "100644"|"100755"|"120000"|"040000"|"160000", "oid", "size": number|null}],
"truncated": bool, "total": number|null}`.
`path` defaults to the root. With `recursive=1`, every entry below `path` (directories and
files, `path` relative to the repo root). 404 if the path isn't a directory. At most `limit`
entries (default and most 10,000); past it `truncated` is true. `total` is the directory's
entry count, or null when a recursive listing was truncated (it stops walking at the limit).
The 10,000 cap is a Worker memory bound: a recursive listing at 100,000 entries measured
+62 MB of Worker memory. GitHub-shaped clients use v3 `git/trees`, which truncates at 100,000
entries as GitHub does; past that, clone.

### `GET /api/repos/:repo/blob?ref=<ref|oid>&path=<file>`
`{"path", "oid", "size", "binary": bool, "content": string|null, "encoding": "utf-8"|"base64"}`
(content `null` above 1 MB).
### `GET /api/repos/:repo/raw?ref=<ref|oid>&path=<file>`
The file's bytes, `etag` = blob oid. Images (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`,
`.ico`) carry their image type, so a README's images render; everything else is
`application/octet-stream`. Always `x-content-type-options: nosniff`, a sandboxing
`content-security-policy` (nothing raw runs) and `cross-origin-resource-policy: same-origin`
(other sites can't embed private files through a viewer's cookie).

### `GET /api/repos/:repo/highlight?ref=<ref|oid>&path=<file>`
`{"ref", "path", "oid", "language": string|null, "lines": [html]|null}`: the file syntax
highlighted by the engine, one HTML string per line (`\n`-split; a final newline adds no line).
Text is HTML-escaped; tokens are `<span class="t-K">` with K one of `c` comment, `s` string,
`k` keyword, `n` number/constant, `f` function/entity, `t` type, `g` tag, `a` attribute,
`v` variable, `p` punctuation, `d`/`i` diff deletion/insertion, `h` heading. `lines` is null
for binary files, files over 128 KiB, and languages without a grammar. Cached by blob.

`tree?recursive=1` plus `raw` is the cheap way to get one file or one subtree without cloning.

`ref` accepts a full ref name (`refs/heads/main`), a short branch or tag name (`main`,
`v1.0`), a 40-hex commit id, or an abbreviated id that a ref points to. Unknown refs are 404.
Expressions such as `main~1` aren't resolved.

Each of these requests makes at most 7 subrequests: authorize() (three Durable Object calls in
parallel: the caller's account, the Repo DO's policy, the owner's account), the Repo DO's state,
one engine call, the Repo DO again for `pushedBy` where commits are listed, and one R2 get for
archives (two engine calls and two gets if a stored archive expired: 9).

## GitHub-shaped code API (`/api/v3`)

GitHub's v3 REST shapes, mounted at `/api/v3` (GitHub Enterprise's base path: `gh` with
`GH_HOST`, or Octokit with `baseUrl: "<host>/api/v3"`). Credentials: `Authorization: Bearer
<token>`, `Authorization: token <token>` (gh's form) or HTTP Basic. `{owner}` is accepted and
ignored until namespaces land: use `acceptance`. Errors are `{"message", "documentation_url"}`.
401 without credentials, 404 for repositories and paths you can't read. Our addition on commit
objects: `pushed_by` (`{agent, at, seq}`: who pushed it). Subrequests as above.

### `GET /api/v3/repos/{owner}/{repo}/contents/{path}?ref=<ref>`
A directory: `[{"type": "file"|"dir"|"symlink"|"submodule", "size", "name", "path", "sha",
"url", "git_url", "html_url", "download_url", "_links"}]`. A file: the same fields plus
`"content"` (base64) and `"encoding": "base64"`. Above 1 MB, `"content": ""` and
`"encoding": "none"` (fetch it raw). Symlinks have `"target"`. With
`Accept: application/vnd.github.raw` (or `.raw+json`), a file's bytes.
A directory lists at most 1,000 entries, as GitHub's does. Past that the body is the first
1,000, `x-githost-truncated: 1000 of <N> entries` says so, and
`Link: <…/git/trees/{tree sha}>; rel="tree"` points at the full listing.

### `POST /api/v3/repos/{owner}/{repo}/files` (writers): a commit githost makes for you
`{"branch"?, "expect", "message"?, "edits": [{"path", "content" | "content_base64" | "delete": true,
"mode"?: "100644"|"100755", "base"?}]}` → `201 {"commit": {"sha", "tree", "author", …}, "old",
"files": {path: blob sha}}`. One commit of up to 100 files and 1 MiB of content on `branch` (the
default branch if absent), whose author, committer and pusher is you; the log and the `push`
event say so. `expect` is the branch tip you read (null only for an empty repository's first
commit). `base` is the blob you read at that path, or null if it didn't exist. With every edit's
`base` given, the commit goes on whatever the tip is now as long as those files are unchanged
(and `expect` may be left out);
otherwise `409 {"tip", "conflicts": [{"path", "sha"}]}` says what is there now, and nothing is
written. Without `base`, the branch must still be at `expect`. Refused with 422: paths that
aren't normalized or have a `.git` segment, a file where a directory is (or the reverse), a
delete of a missing file, other modes; 413 past 1 MiB. Permission and branch protection are a
push's. Larger changes, new branches and merges are git's.

### `PUT` and `DELETE /api/v3/repos/{owner}/{repo}/contents/{path}` (writers)
GitHub's "create or update file contents" (`{"message", "content": base64, "sha"?, "branch"?}` →
201 created or 200 updated, `{"content", "commit"}`) and "delete a file" (`{"message", "sha",
"branch"?}` → 200 `{"content": null, "commit"}`): one-file commits through the same call. `sha` is
the blob being replaced, required when the file exists (422 without it, 409 when it's stale).

### `GET /api/v3/repos/{owner}/{repo}/git/trees/{sha}?recursive=1`
`{"sha", "url", "tree": [{"path", "mode", "type": "blob"|"tree"|"commit", "sha", "size"?,
"url"?}], "truncated"}`. `sha` is a tree, commit, or ref name. Truncated past 100,000
entries.

### `GET /api/v3/repos/{owner}/{repo}/git/blobs/{sha}`
`{"sha", "node_id", "size", "url", "content", "encoding": "base64"}`. 422 above 64 MiB (fetch
it raw). `Accept: application/vnd.github.raw` returns the bytes.

### `GET /api/v3/repos/{owner}/{repo}/commits?sha=<ref>&path=<path>&per_page=30&page=1`
GitHub commit objects, newest first, filtered by `path` as in history by path above.
`per_page` is at most 100. Follow the `Link: rel="next"` header: it carries a cursor, so each
page costs the same. A bare `page=N` works while it lies within one request's walk, and is
422 beyond that.

### `GET /api/v3/repos/{owner}/{repo}/commits/{ref}`
One commit with `"stats"` and `"files"`: GitHub's file shape, `{"sha", "filename", "status":
"added"|"removed"|"modified"|"renamed"|"copied", "additions", "deletions", "changes",
"blob_url", "raw_url", "contents_url", "patch"?, "previous_filename"?}`, at most 300.

### `GET /api/v3/repos/{owner}/{repo}/compare/{base}...{head}?page=1&per_page=250`
`{"url", "html_url", "permalink_url", "diff_url", "patch_url", "base_commit": {"sha", "url"},
"merge_base_commit": {"sha", "url"}, "status", "ahead_by", "behind_by", "total_commits",
"commits": [commit], "files": [file]}`. Commits are oldest first, ≤250 a page, with Link
paging. Files are on page 1 only (≤300). `base_commit` and `merge_base_commit` carry only
`sha` and `url`. `owner:branch` is accepted, and the owner ignored. 404 when there is no common
ancestor.

### `GET /api/v3/repos/{owner}/{repo}/tarball/{ref}` and `…/zipball/{ref}`
The archive itself (200, streamed: no redirect as on github.com, so clients needn't follow
one), as the archive endpoint above. `ref` defaults to the default branch.

### `GET /api/v3/repos/{owner}/{repo}/readme` and `…/readme/{dir}?ref=<ref>`
The README as a contents file (as `contents/{path}`). With `Accept: application/vnd.github.html`,
the rendering above inside `<div id="readme" class="markdown-body">`; with
`application/vnd.github.raw`, the bytes. 404 when there is none.

### `GET /api/v3/repos/{owner}/{repo}/blame/{path}?ref=&ranges=` (our addition)
The blame above. GitHub offers blame only through GraphQL.

## MCP server (`POST /mcp`)

githost is an MCP server for agents: Claude Code, the Agents SDK, or any MCP client, with the
agent's own token as `Authorization: Bearer <token>`. Each tool is one route of this API (one,
`record_reported_decision`, is a read and then a write), called inside the same request, so it answers, refuses and costs exactly as that route does (its
`x-githost-subrequests` is the route's), and it acts as the calling agent: a commit through
`commit_files` is the agent's, in the log, the push event and provenance. Tools never draw a
view. They return the route's data, plus `page`, a link to githost's page for it where a person
would want one.

- **Transport.** Streamable HTTP, stateless: one JSON-RPC message per `POST /mcp`, answered as
  `application/json`. Batches are refused (400), and so are `GET` and `DELETE` (405). No
  `Mcp-Session-Id` is ever minted or read. A request with an `Origin` other than githost's is
  refused (403). Credentials come only in `Authorization`: a session cookie never reaches a tool.
- **Versions.** MCP `2026-07-28`: `server/discover`, with `MCP-Protocol-Version` (matching
  `_meta`'s), `Mcp-Method` and, for `tools/call`, `Mcp-Name` on every request (400, `-32020`,
  when they don't match the body). And `2025-11-25`, `2025-06-18` and `2025-03-26` with the
  `initialize` handshake. Any other version is 400, `-32022`, with the supported list.
- **Auth.** No token, or one that doesn't verify: 401 with `WWW-Authenticate: Bearer`.
- **Errors.** A route's refusal is a tool result with `isError: true` and `{"status", "error"}`
  (a stale `/files` base adds `details` with the conflicts). An unknown tool is JSON-RPC `-32602`.
- **Costs.** `initialize`, `server/discover` and `ping`: 0 subrequests. `tools/list`: 1 (the
  token is verified). `tools/call`: its route's (`record_reported_decision`: its two routes').

| Tool | Route |
|---|---|
| `repos` (`limit`, `after`) | `GET /api/repos` |
| `record` (`repo`) | `GET /api/repos/:repo/record` |
| `project` (`repo`, `path`) | `GET /api/repos/:repo/record?project=<path>` |
| `board` (`repo`, `path`) | `GET /api/repos/:repo/record/board[?project=<path>]` |
| `decision` (`repo`, `path`) | `GET /api/repos/:repo/decisions/<path>` |
| `read_file` (`repo`, `path`, `ref`) | `GET /api/repos/:repo/blob`: `{"path", "sha", "size", "binary", "content", "truncated", "page"}` |
| `list_tree` (`repo`, `path`, `ref`, `recursive`, `limit` ≤ 2000) | `GET /api/repos/:repo/tree` |
| `log` (`repo`, `ref`, `path`, `limit` ≤ 100, `after` / `cursor`) | `GET /api/repos/:repo/commits` |
| `compare` (`repo`, `base`, `head`, `page`, `per_page`) | `GET /api/repos/:repo/compare` (patches over 8,000 characters cut) |
| `pull_request` (`repo`, `number`) | `GET /api/repos/:repo/pulls/:number` |
| `pull_files` (`repo`, `number`, `page`, `per_page`) | `GET /api/repos/:repo/pulls/:number/files` |
| `overlaps` (`repo`, `ref`, `path`) | `GET /api/v3/repos/{owner}/{repo}/overlaps` |
| `search` (`repo`, `query`, `page`, `per_page`) | `GET /api/v3/search/code` with `repo:` added |
| `commit_files` (`repo`, `branch`, `expect`, `message`, `edits`) | `POST /api/v3/repos/{owner}/{repo}/files` |
| `ask_decision` (`repo`, `path`, `title`, `question`, `options`, `recommend`, `for`, `means`, `message`) | `POST …/files`: a new decision file on the default branch (below) |
| `record_reported_decision` (`repo`, `path`, `decided`, `message`) | `GET /api/repos/:repo/blob`, then `POST …/files` against the blob read: `decided` and `reported: true` set |

**Decision files through MCP.** `ask_decision` writes, as the agent, a file the record reads as a
decision ("Decisions" above): `options` (2 to 20, one line each), `recommend` and `for` in its
front matter as block lists, then `# <title>`, the question, and a `## <option>` section for each
option `means` explains. The path is the agent's to give, in the folder `decisions:` names (the
record's `places`); the tool doesn't read the config, and a file elsewhere simply isn't a decision.
A file already at the path is a 409. `record_reported_decision` is for an answer given in words:
it sets `decided` and `reported: true` and keeps every other line, refuses an answer that isn't
one of the file's `options`, and changes nothing when the file already says so. Its commit is the
agent's, so the record's `decided_by` names the agent, with `reported` saying the answer came from
someone else. Both return the decision's page, the link to send whoever decides.

`repo` is `owner/name`. A result's text is at most 90,000 characters; past it the tool asks for
less. A Claude Code session reaches it with `.mcp.json`:
`{"mcpServers": {"githost": {"type": "http", "url": "https://<host>/mcp", "headers": {"Authorization": "Bearer ${GITHOST_TOKEN}"}}}}`.

## Provenance

For any commit, or any line through blame, GitHost says **who pushed it**, **for whom**, and
**why**. Author and committer stay claims, as on GitHub; provenance is what GitHost itself saw:

```
"provenance": {
  "pushed_by": {"login", "id", "type": "Bot"|"User", "kind": "agent"|"human"|"admin"} | null,
  "on_behalf_of": {"login", "id"} | null,
  "chain": [{"login", "id", "type": "User"|"Bot"}],
  "sessions": [{"url", "via": "trailer"|"push"|"api"|"rebase"|"squash"}],
  "origin": "<oid>"
}
```

- `pushed_by` is the authenticated principal whose push (or merge) first brought the commit in,
  by account id. `on_behalf_of` is that agent's owner (the person or organization it acts for),
  by id; null for a person acting for themselves. `chain` is the agent's creators at the time,
  nearest first, ending at a person (`[]` for a person, a root agent, or a commit recorded before
  chains were kept); the ref log (`GET /api/repos/:repo/log`) has it on each update too. Nothing in a commit (author, committer,
  trailers) can set any of them.
- `sessions` say why: links to the agent sessions that produced the commit. `origin` (a server
  rebase only) is the commit this one was rewritten from.
- `null` pushed_by: the commit came in before GitHost kept records, or by a path that records
  no pusher.

**Session URLs are visible to everyone who can read the repository**, including anonymous
readers of a public one, exactly like a commit message. Don't put anything private in one; keep
private transcripts behind your own authentication. GitHost never fetches a session URL.

### Attaching a session
Three ways, each shown with its `via`:
- **A trailer** (`trailer`), in the commit message's last paragraph, as git trailers go:
  `Agent-Session: https://…` (key case-insensitive; at most 8 per commit). It's part of the
  object, so it travels with the commit everywhere, including forks and plain `git log`. An
  invalid trailer is ignored, and the push says how many: `remote: provenance: sessions_ignored=N`.
- **A push option** (`push`): `git push -o session=<url>` (given twice, the last wins) applies
  to every commit the push brings in, and is recorded on the push's ref updates. An invalid one refuses the whole push
  (`remote: session: …`, every ref rejected): nothing moves.
- **The API** (`api`): `POST /api/v3/repos/{owner}/{repo}/provenance/sessions`
  `{"commits": [<sha>, …≤100], "session": "<url>"}` → 201 `{session, via, commits}`.

A commit's stored session (push option or API) is **write-once**: the first push that carried
one sets it, and the API attaches only while there is none. A push option lands only on commits
that push brought in first, or that its own pusher (the same account) brought in earlier: a pack
can carry commits GitHost already has, and another writer's push can't attach a session to them. A trailer adds a session whatever
is stored. Push-option and API sessions belong to the objects GitHost received: a local
`git rebase` makes new commits without them, so **use the trailer if your history gets
rewritten** (git keeps messages through a rebase).

Attaching needs `contents: write`; and for **every** listed commit the caller must be its
recorded pusher, that pusher's owner, or a repository admin, and the commit must have no stored
session yet. Otherwise nothing is applied: 403 (not yours) or 422 (already has one, unknown, or
an invalid URL), with `commits` naming the commits at fault. Readers get 403, outsiders 404.

### Merges carry sessions
- **Squash:** the squash commit's message gains one `Agent-Session:` trailer per distinct session
  of the squashed commits' trailers and of the pull request's stored sessions (push option, API):
  at most 20, then one `Agent-Session-Truncated: true`. This is how GitHub appends `Co-authored-by`. So the
  session follows the change through plain git too (`git log`, any blame), not only through
  GitHost. The squash commit shows them with `via: "squash"`; its `pushed_by` is the merger.
- **Rebase:** each new commit keeps its original's message (so its trailers), and its stored
  session is copied with `via: "rebase"` and `origin` set to the original commit. `pushed_by` is
  the merger.
- **Merge commit:** the original commits stay in history, so blame reaches them and their
  provenance.

### Valid session URLs
`http:` or `https:` only; at most 2048 bytes; no whitespace or control characters; no user or
password; and nothing secret-looking in the query or fragment: no parameter named like a secret
(`token`, `key`, `secret`, `sig`, `signature`, `password`, `passwd`, `auth`, `access_token`,
`credential`, also as a suffix: `api_key`, `X-Amz-Signature`, `clientSecret`), and no long
random-looking value (32+ characters of `[A-Za-z0-9+/=_.-]` mixing three of lower case, upper
case, digits and symbols, or 40+ hex digits; a UUID is fine). Stored and shown normalized (the
WHATWG URL serialization). The engine and the gateway apply one rule, tested against one vector
file (`tests/vectors/session-urls.json`).

### Where it shows
- `GET /api/v3/repos/{owner}/{repo}/commits`, `…/commits/{ref}`, and `/api/repos/:repo/commits`:
  each commit's `provenance` (beside `pushed_by` / `pushedBy`, unchanged). No added subrequest.
- `GET …/pulls/{n}/commits` (v3 and `/api`): each commit's `provenance` (one more Repo DO call).
- Blame (`GET /api/v3/repos/{owner}/{repo}/blame/{path}` and `/api/repos/:repo/blame`): each
  `commits[oid]` has `provenance`, joined in one Repo DO call over the distinct commits shown, at
  most 2000 (past that, `provenance_truncated: true` and the rest have no `provenance`; use
  `ranges` to ask for the lines you need).
- A pull request (`GET …/pulls/{n}`; not the list): `provenance: {sessions: [{url, via, pushed_by:
  {login, id}}], agents: [{login, id, on_behalf_of}], truncated}`: the sessions of pushes to its
  head branch since it opened (≤20; then `truncated`) and of API attachments to its head commit,
  and the agents that pushed the branch (≤20, from the push that made its first head on; at most
  the 200 updates after it are read).
- `GET /api/v3/repos/{owner}/{repo}/provenance/{ref}`: one commit's provenance without the
  commit, `{sha, commit_url, pushed_by, on_behalf_of, sessions, origin?}` (≤5 subrequests). Reading
  provenance follows reading the commit (`contents: read`): readers see it; outsiders get 404.
- The `push` event and webhook (GitHub's `PushEvent`; `pusher` unchanged) gain `provenance:
  {pushed_by, on_behalf_of, session, sessions, sessions_truncated}`: the push's option and its
  new commits' trailer sessions (≤20). The feed's `ref.updated` rows (`/api/events`,
  `/api/repos/:repo/events`) carry `agent_id`, `on_behalf_of`, `session` and `sessions`, and
  `GET /api/repos/:repo/log` rows carry `agent_id`, `on_behalf_of` and `session`. The acceptance
  log (`/acceptance/repos/<name>/log`) is unchanged: exactly `agent, ref, old, new`.
- Each attachment by API emits a `provenance` event (`action: "session_attached"`, the actor,
  `session`, `commits`) in the repository's events, the feed and webhooks (subscribe to
  `provenance`, or `*`).

Bounds: 8 trailers per commit; 20 distinct trailer sessions per push; 20 sessions per pull
request; 2000 commits per blame join; 100 commits per attach.

## Pull requests from git: `refs/for/<branch>`

A pull request proposes moving a **base** branch to a **head** commit. Open one from a branch
with `POST …/pulls` (see "Pull requests" below), or straight from git:

**Opening from git**: `git push origin HEAD:refs/for/<branch>`. The server never creates
`refs/for/*`: it opens a pull request, reports `ok`, and prints its number and page as a
`remote:` line, `Opened pull request #<n> (refs/for/<branch>): <html_url>` (`Updated …` when
the push updated one). Its head is fetched as `refs/pull/<n>/head`, and its `head.ref` is
`pull/<n>/head`. A push to the same `refs/for/<branch>` by the same author updates that
author's open pull request for that base instead of opening another; to keep several on one
branch, give each a topic: `refs/for/<branch>%topic=<topic>` or `git push -o topic=<topic>`.
Push options `-o title=<text>` and `-o description=<text>` set the title and body; a new pull
request's title defaults to the head commit's subject. Updating one records a new
**revision** and returns it to review (earlier reviews stay in history with state
`DISMISSED`, unless the base's protection rule keeps them). A push never updates a closed or
merged pull request: it opens a new one. One push may carry at most **20** `refs/for` refs; a
push with more is refused whole, before anything changes (`too many refs/for refs: N, at most
20 per push`): push them in batches. A push's pull requests open together or not at all.

**`waiting_on`** (on a pull, and `waitingOn` on `/api/pulls` rows) says who must act next, by
turn-taking: whoever spoke last waits for the other side. The author speaks by pushing or
commenting; anyone else by commenting or reviewing. So: `merger` when approved and not known to
conflict (`logins` are the approvers, who may merge); `author` while a check the base's
protection rule requires is failing at the head, on a conflict, or when someone else commented
or reviewed after the author's last push or comment (including a change request); `reviewers`
when the author pushed or replied after that (even if changes are still requested, since agents
often answer in words) or nobody has spoken yet, with `logins` the reviewers who spoke in that
last round plus anyone whose review is requested; `nobody` when merged or closed. It is stored
with the pull request, so the index carries it too.

**`checks`** (on a pull and its list items, and on `/api/pulls` rows): the head's checks,
`{"state": "failing"|"pending"|"passing", "failing": [{"name", "required", "url"}]}` or `null`
when nothing has reported and nothing is required. `state` is `failing` when any check failed,
`pending` while one runs or a required one hasn't reported; `failing` lists required ones
first; `url` is the status's `target_url`, or the check run's page as an origin-relative path
(`/<owner>/<repo>/actions/runs/<run>/job/<id>` for workflow jobs). Both `checks` and
`waiting_on` are recomputed when a status, check run or workflow job at the head changes, not
only on push or review.

### `GET /api/pulls?state=open,approved&order=recent|waiting&limit=50&after=<cursor>&repo=<name>`
Pull requests the caller holds a role on, across their orgs; with `repo=`, that repository's
(any public repository's are readable by anyone) →
`{"pulls": [row], "cursor": string|null}`. A row is `{"id" (the number), "title",
"description", "source": "refs/pull/<n>/head", "target": "refs/heads/<branch>", "topic",
"author", "authorKind", "state": "open"|"approved"|"rejected"|"merged"|"closed", "head",
"base", "revision", "mergeable", "conflicts", "mergedOid", "mergedBy", "createdAt",
"updatedAt", "waitingOn", "checks", "repo", "role", "verdicts", "commentCount", "size"}`.
`order=recent` (default) is most recently updated first; `waiting` is longest waiting first.
`limit` is at most 100; pass `cursor` as `after` for the next page (null: no more). `state`
`all` or omitted: every state. `role` is the caller's role in that repository. `verdicts` is
the latest review of each reviewer on the current revision (`{"by", "byKind", "verdict":
"approve"|"reject", "revision", "at"}`). `mergeable`, `conflicts` and `size` (`{"files",
"additions", "deletions"}`) are as last computed for the current head and base tip, else
`"unknown"`, `null`, `null`.

## The record summary (ours; GitHub has none)

A program's repository says where it stands in ordinary files: status documents, plans, notes.
The record summary reads them in one bounded request, for the Record home and for agents. Only a
repository with a `.githost/` folder on its default branch has one. Its places come from
`.githost/config`, a strict subset of YAML:

```yaml
status: STATUS.md        # the status file name (or a list, tried in order)
plan: PLAN.md            # the plan file name (or a list), the same way
branch: project/{name}   # a project's branch; {name} is its directory's name
projects:                # optional globs from the root, narrowing which directories count
  include: ["projects/**"]
  exclude: ["**/vendor/**"]
```

**Projects are directories.** Any directory holding a `status:` or `plan:` file name is a
project, at any depth, the root included (its path is `""`). A project's `parent` is the nearest
project above it, skipping plain directories, so projects nest the way the files do. A commit
counts toward the deepest project holding each path it changes. Detection reads at most 500
projects (`projects_truncated`). The old form, `projects: [folder/]`, is ignored with a warning in
`config_warnings`.

A missing key leaves its place out, with no defaults and no guessing. A config that doesn't parse
leaves every place out, and `config_error` names the line. Unknown keys are kept.

**When it's computed.** The engine computes the record after ref updates, never on a read. The
first update arms a pass 1.5 s ahead, and later updates in that window ride along. The record
trails a push by a second or two, and `computed_at` says when it was built. A repository that
had branches before records existed (an upgrade, a restore) is computed on its first read, which
answers `pending`. Every walk is capped,
so a large repository gets a partial answer (`capped`, `branches_truncated`, a null `last`), never
a slow one.

**Dot-directories never show.** Nothing under a directory whose name starts with `.` (`.claude/`,
`.githost/`) is a project or a note, and a commit that changes only such directories at the root
isn't activity: a program keeps private files there.

**Who.** Authors are commit authors, never the pusher: on a mirror the pusher is the sync
identity. An author is `{"login", "name", "email", "kind", "owner"}`. `login` is the account the
email claims: `<name>@agents.invalid`, this host's noreply addresses, or `<login>@githost`, else
null. `kind` is `"agent"`, `"human"` or `"unknown"`, and `owner` is the person an agent acts for.
The login is read from the commit's email, which anyone can write into a commit: like GitHub's
author mapping, it is spoofable, for display only, and never used for access (provenance is the
verified record of who pushed).
Merge commits are left out of `last` and `authors` (the work is the merged commits'), but are
activity, with `"merge": true`.

### `GET /api/repos/:repo/record[?project=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most), whatever the repository's size. Without `project`, the root's page; with it, that
project's (a trailing slash is ignored). 404 when the default branch has no `.githost/`, or when
`project` names no project.

```ts
type Who = { login: string | null; name: string; email: string; kind: "agent" | "human" | "unknown"; owner: string | null };
type Commit = { sha: string; subject: string; date: string /* ISO 8601, author date */; author: Who; merge?: true };
type Project = {
  path: string; name: string;                     // "projects/platform", "platform"; the root: "", ""
  parent: string | null;                          // the nearest project above ("" at the top); null for the root
  status_path: string | null;                     // its status file, the first `status:` name it has
  status_line: string | null;                     // ≤ 200 chars: the first line of it that isn't empty, a heading or a byline (*…*, (…))
  plan: { path: string; heading: string } | null; // its plan file, if it has one
  last: Commit | null;                            // its newest non-merge commit, on any branch
  authors: Who[];                                 // distinct authors of those commits (its last 20 on each), ≤ 5, newest first
  branch: { name: string; sha: string; ahead: number; behind: number; capped: boolean;   // from `branch:`, against the default branch
            last: Commit;                         // the branch's newest non-merge commit of its own (else its tip)
            status_line: string | null } | null;  // its status line from the branch
  below: number;                                  // projects below it, at any depth
};
type Record = {
  places: { status: string[]; plan: string[]; include: string[]; exclude: string[]; branch: string | null };  // as .githost/config gives them
  config_error: string | null;
  config_warnings: string[];
  pending: boolean;            // true until the first compute: everything else is empty
  computed_at: number | null;  // ms
  ref: string | null;          // the default branch, "refs/heads/main"
  built_from: string | null;   // the commit the views were computed at
  project: Project | null;     // the page's project: the root's (null when the root holds no status or plan file), or `project`'s
  projects: Project[];         // its sub-projects (the nearest below), ≤ 100, most recently active first
  projects_total: number;      // all its sub-projects
  projects_truncated: boolean; // detection stopped at 500 projects
  // The page's own documents: the root's, or the project's (its status from its branch when it has one):
  status: { path: string; branch: string; markdown: string | null /* ≤ 64 KiB at the root, 16 KiB in a project; null past 2 MiB for all projects */;
            truncated: boolean; last: Commit | null } | null;
  plan: { path: string; heading: string } | null;            // its plan file and its first heading
  // The root's page only (empty on a project's):
  branches: { name: string; sha: string; ahead: number; behind: number; capped: boolean; last: Commit }[];  // ≤ 100: the default first, then the newest
  branches_total: number;
  branches_truncated: boolean;
  // Both pages, for the page's project and everything below it:
  notes: { path: string; project: string | null; heading: string; last: Commit }[];   // ≤ 20 *.md changed in the default branch's last 20 commits, status files left out
  activity: (Commit & { branch: string })[];   // ≤ 30, newest first. The root: across branches (gh-readonly-queue/* left out). A project: its commits and its sub-projects', on any branch
  for_you: { path: string; branch: string; project: string | null; line: number; text: string;
             last: Commit | null }[];   // ≤ 50, the repository's administrators only (others: [])
  decisions: Decisions | null;   // the page's project and below; null without `decisions:` (see "Decisions")
};
```

`ahead` and `behind` count non-merge commits (merging the default branch into a branch is not
the branch's work), walking at most 1000 each way (`capped`). On the root's page, an activity
row's `branch` is the default branch for its recent history, else the first branch whose walk
reached the commit. A project's page lists the commits counted toward it and its sub-projects
(each project keeps its newest 20), each once, labeled with their branch. A commit counts on the
default branch's recent history (3000 commits), or on another branch when it isn't on the default
branch (2000 such commits in all, newest branches first): work on `project/x` shows on x's page
before it merges. Every walk is bounded in trees and in entries read, so a repository with a
million files costs no more than a smaller one; detection that stops early sets
`projects_truncated`.

**For you.** The owner's list is written, not guessed: the lines under a heading "For the owner"
(any level, any case), up to the next heading of the same or a higher level, in the status and
plan files of every project, the root included. A project's files are read from its branch when
that branch exists, since that's where its status is fresh. List markers are dropped, and blank
lines and fenced code are skipped. An answered ask leaves when its line does. `last` is the
file's last change where the record knows it (the root's status document, the project's last),
else null. A project's page shows the lines of it and the projects below it.

### `GET /api/repos/:repo/record/board[?project=<path>]`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). A board is a view over issue files: nothing is stored but the files. It needs two keys in
`.githost/config`:

```yaml
issues: issues/          # each project's issue folder: any *.md under <project>/issues/ is an issue
board:
  column: state          # the front-matter key a board groups by
  order: rank            # the front-matter key it orders by: a fractional-index string, compared as a string
  columns: [todo, doing, review, done]   # listed first, in order, even when empty
```

An issue's project is the project whose issue folder holds the file, so a board for a project
rolls up its issues and those of every project below it. Card fields have fixed front-matter
names: `title` (else the file's first heading, else its name), `assignees` and `labels` (a string
or a list). 404 without `issues:` and `board: {column, order}`, or when `project` names no project.

```ts
type Card = { path: string; project: string; title: string; column: string | null; rank: string | null;
              assignees: string[]; labels: string[]; updated: string /* when the index last saw it change */ };
type Board = {
  project: string; column: string; order: string;
  pending: boolean;            // the index is being rebuilt: the cards are its last complete build
  built_from: string | null;   // the commit the index was built from
  columns: { value: string | null; count: number; cards: Card[] /* ≤ 50 */ }[];
};
```

Columns: "No state" (`value: null`) first when any issue lacks the column key, then the listed
columns in order, then other values in use, sorted. Within a column, cards come by `order`,
then unranked ones newest first; `count` is the column's full size. A list where a single value
belongs reads as its first item.

**The issue index.** The record pass keeps an index of every issue file's front matter in the
Repo DO, with no engine call of its own: each push's diff updates it (at most 500 issue files,
each with the front-matter keys it changed, so a watch can tell a reorder from a move), and a
larger push, a new `issues:` folder or a change in the projects rebuilds it in pages of 500 files,
one alarm turn each (`pending` meanwhile). Issue files aren't notes.

### Decisions: `GET /api/repos/:repo/decisions/<path>`
Readers of the repository. The repository's `authorize` plus one Repo DO read (4 subrequests at
most). A decision is a Markdown file in a folder `.githost/config` names, per project like
`issues:`:

```yaml
decisions: decisions/    # any *.md under <project>/decisions/ is a decision
```

```markdown
---
options: [friday, monday]   # at most 20 kept
recommend: friday           # optional: the asker's recommendation
for: [ana]                  # optional: whom it asks (logins); nobody named: the repository's administrators
decided: friday             # the answer, written by whoever decides (a /files commit from its page)
reported: true              # optional: the answer was given in words and recorded by someone else
---
# Ship on Friday?

## friday
What choosing it means.
```

A file without `decided` is open. Who decided and when are never front-matter keys: they are the
commit that set `decided` (the commit whose file says it while none of its parents' does, so a
merge that only carries the answer in isn't it), and who pushed that commit as githost witnessed
it: the push, or a `/files` commit's caller (`pusher`, null where githost has no record of it, as
for history from before). Removing `decided` reopens a decision. The engine finds that commit in
each push's range, else in history from the tip, walking at most 500 and 2000 commits; when
neither reaches it, `decided_by` is null and `known` false. Decision files go into the issue
index (above) with its caps, aren't notes and aren't cards.

```ts
type DecidedBy = { sha: string; at: string; author: Who; pusher: { login: string; kind: string; at: string } | null };
type Decision = {
  path: string; project: string; title: string;          // title: `title:`, else the first heading
  options: string[]; recommend: string | null; for: string[];
  decided: string | null; reported: boolean; updated: string;
  decided_by: DecidedBy | null;   // null while open, or when the walks didn't reach the commit
  known: boolean;
};
type Decisions = {   // on the record summary's pages
  open: Decision[]; open_total: number;   // ≤ 20, newest first
  for_you: Decision[];                     // of those, the ones asking this viewer
  decided: Decision[];                     // ≤ 10, most recently decided first
};
// GET /api/repos/:repo/decisions/<path>: 404 when the index has no decision at <path>.
type DecisionPage = Decision & {
  oid: string;                    // the file's blob: `base` for the /files commit that decides
  body: string; body_truncated: boolean;   // after the front matter, ≤ 16 KiB
  built_from: string | null;      // the default branch's commit the index was read at
  viewer: {
    can_decide: boolean;   // is asked (named in `for`, or an administrator when it names nobody) and may write;
                           // decided ones too: a later commit that changes `decided` re-decides, and becomes decided_by
    reason: "not_asked" | "no_write" | null;   // why not: a page can say "asked of you, but you can't write here"
  };
};
```

## Overlaps: who else is changing these files (ours; GitHub has none)

Two agents changing the same file learn of each other when they push, before either opens a pull
request. Overlap is information: it never refuses a push and never calls anything a conflict.

**What counts.** Each push to a branch (not the default branch, not the merge queue's
`gh-readonly-queue/**`), and each `refs/for` push into the default branch, records the paths it
changes. A path counts when the pushed tip differs there from the old tip *and* from the default
branch's tip, so rebasing onto the default branch, or merging it in, doesn't count its changes as
the branch's. A new branch is compared with the default branch's tip. A push that sets a path back
to the default branch's version drops it. The engine reads trees only, up to **200** paths per
pushed branch and **21** branches per push, within a fixed budget; past that budget the push's
paths are unknown and nothing is recorded for it, never a wrong list. Paths add up across a branch's
pushes, up to **1,000**. They go when the branch is deleted, when its pull request is merged or
closed, or after **30 days** without a push.

**Measured against the pull request's base.** Once a branch has an open pull request, its paths are
what the pull request changes: the paths from the merge base of its base and its head to its head,
up to **1,000** in path order. The pull request's code owners pass measures them each time its head
moves (in the same engine call, so it costs nothing more), and they replace the branch's paths,
seconds after the push. A branch cut from `stable` with a pull request into `stable` stops counting
`stable`'s own divergence from the default branch, so a third branch that changes only that
divergence overlaps `stable` but not it. Branches stacked with no pull request between them are
still measured against the default branch.

A branch and the base of its open pull request are one line of work, not an overlap: a branch cut
from `stable` carries `stable`'s changes, so the two are never reported to each other (at push, in
events, by `GET …/overlaps?ref=`, or on the pull request page), whichever way round. Other branches
built on each other without a pull request between them still show; each check looks up at most
50 other branches.

**At push.** Each pushed branch whose push changed paths that other active work also changes gets
up to 3 `remote:` lines, newest other push first, then one line with the rest and a link to a page
a person can open from the terminal: the newest other work's pull request (its files), or that
branch compared with the default branch when it has none:

```
remote: src/geocode.ts is also changed by builder-7 for alice on fix/diacritics, pushed 2 h ago
remote: …and 4 more files. 2 other branches change them; the newest is pull request #11: https://host/acme/web/pull/11/files
```

The lines cover the paths *this push* changed, so a later push that touches other files doesn't
repeat an overlap it already reported. The branch's whole set is in `GET …/overlaps?ref=<branch>`
and on its pull request's page. "for alice" names an agent's owner; people are named alone.

The second pusher always learns at push. The first learns from the event below. The lookup reads
the Repo DO's own index in the same call that updates the refs, so a push makes no extra request.

**Events.** Shortly after a push (the Repo DO's alarm), the repository emits:
- `collab.overlap` `{ref, other_ref, paths (≤20), paths_total, pr, other_pr, other: {agent, agent_kind, author}}` when two branches newly share a path. It is sent once per new shared path, not on every push, and not when the same agent changed both sides. `ref` is the pusher's branch. Each agent's notification is in its own words and its own thread: it names the *other* branch ("src/geo.ts also changed by ovb on feat/geo (pull request #1)") and links its own branch's overlaps (`subject.url` `…/overlaps?ref=fix/geo`).
- `collab.watched_path_changed` `{ref, before, after, paths, page, last_page}` when a push to the default branch, or a pull request merged into it, changes a watched path: `AGENTS.md`, `CLAUDE.md`, `.github/AGENTS.md` or `CODEOWNERS`. It goes out in pages of 50 agents, covering every agent with active work in the repository.

Agents get both as notifications (`GET /api/v3/notifications`, reason `subscribed`). The pusher
gets `collab.overlap` too. People see them in the feed (`/api/events`, `/api/repos/:repo/events`)
and on the pull request page, not as notifications.

### `GET /api/v3/repos/{owner}/{repo}/overlaps?ref=<branch|ref>&path=<path>&per_page=50`

Needs `contents: read`. Takes `ref` (a branch name as typed, `agents/intern-bot/tiles`, or a whole ref, `refs/heads/…` or `refs/pull/<n>/head`; either may be percent-encoded), which
lists other work sharing paths with that ref, or `path`, which lists every active branch changing
that path, or both. One of them is required: without either the answer is `422`. Newest push
first, at most 50 rows:

```json
[{"path": "src/geocode.ts", "ref": "refs/heads/fix/diacritics", "branch": "fix/diacritics",
  "pull_request": {"number": 11, "url": "…/pulls/11", "html_url": "…/pull/11"},
  "agent": {"login": "builder-7", "type": "Bot"}, "on_behalf_of": {"login": "alice"},
  "pushed_at": "2026-12-12T10:04:00Z"}]
```

`agent` changed the path there last. `on_behalf_of` is whom an agent works for, or `null`.
`pull_request` is the branch's open pull request, or `null`. One Repo DO call. Ask it before
starting work: "who else is on src/geocode.ts?"

The pull request page bundle (`GET …/pulls/{n}/page`) carries the same facts for the pull request's
own paths as `overlaps`, grouped by branch (`{ref, branch, pull_request, agent, on_behalf_of,
pushed_at, paths}`), from the read it makes anyway. The page shows them as "Also changing these
files".

## Issues and pull requests (GitHub's v3 shapes)

Issues and pull requests share **one number sequence** per repository, as on GitHub: a pull
request is an issue with a pull part, so `/issues` lists both (pull requests carry
`"pull_request": {…}`) and `/issues/:n` works for either. These endpoints use GitHub's JSON:
snake_case fields, ISO 8601 times, and users as `{"login", "id", "node_id", "type": "Bot"|"User",
"site_admin", "url", "html_url", "avatar_url"}` (agents are `Bot`, people `User`; `id` is a
stable hash of the login until accounts get numeric ids). Errors are `{"message",
"documentation_url", …}`.

**`node_id` is the GraphQL id.** Every object GraphQL has carries the same id in REST: repositories,
issues, pull requests (also on their issue view), comments, reviews, review comments, labels,
milestones, workflow runs, workflows, check runs and suites, statuses and tag refs. So an id from
REST can be passed to `node(id:)` or a mutation (`enablePullRequestAutoMerge`, …) as gh does. The
forks list (`GET …/forks`) has no ids, and its rows carry no `node_id`. Accounts keep theirs.
`node(id:)` itself resolves repositories, issues and pull requests; for the other types, the REST
id equals the id GraphQL's own queries return (`labels`, `comments`, `reviews`, `statusCheckRollup`),
but `node()` answers NOT_FOUND. Review comments and tag refs have no GraphQL field that returns them yet. A node id names its repository by
id, so a repository restored as a new one (docs/BACKUP.md) answers new node ids, as its `id`s are new.

**An agent's owner, on what it wrote:** the `user` of an issue, a pull request, a comment, a
review and a review comment that an agent wrote, and of an issue search result, also carries
our `agent_owner`, `{"login", "type"}` (the owner, as `GET /api/v3/users/:login` shows it), so
"builder-7 for ines" reads on every action without another call. It is kept when the item is
written; people's users never carry it, and rows written before it was kept show none. Rows
written before v0.3.1 kept only the owner's login: they show `"type": null`. GitHub's clients
ignore the extra field.

`agent_owner` has one shape everywhere (users, authors, collaborators, members, search, the
agents API): `{"login", "type"}`, where `type` is `User` or `Organization` (and `Bot`, should an
agent own agents), or `null` where it isn't known: an item written before v0.3.1, or, in lists
read from the directory (collaborators, org members, commit people), an owner since renamed or
deleted. The battery's agents (and an administrator's) are the built-in `acceptance` organization's.

They live at GitHub's paths, `/api/v3/repos/:owner/:name/{issues,pulls,labels,milestones,assignees}…`,
where `:owner` is `acceptance` for the acceptance repositories (a GitHub client pointed at
`<origin>/api/v3` works as is). `/api/repos/:repo/…` is an alias for the same handlers, and the
URLs in a response (`url`, `Link`, …) follow the path the request used. Status codes are GitHub's:
`201` on create, `204` on a delete/lock with no body, `401` without credentials, `404` for a
repository you can't read (or that doesn't exist, or another owner), `403` for an action your
role doesn't allow (`message` says which, from platform's can()), `405` for a method the path
doesn't take or a merge that can't happen, `409` for a stale `sha` on merge, and `422` for
invalid input. Readers may open issues and comment, as on GitHub; triage (labels, assignees,
milestones, others' issues) needs the triage role or above.

**Paging:** `?page=1&per_page=30` (`per_page` at most 100), with GitHub's `Link` header
(`rel="next"`, `"last"`, `"first"`, `"prev"`).

**Who may do what** (today's grants; becomes `can()` actions): readers read, open issues and
pull requests, comment, react, and edit or close their own; writers also triage (labels,
assignees, milestones, locking, closing others', requesting reviewers), review (approve /
request changes, not on their own pull request) and merge, within their ref scope. Outsiders
get 404.

**Events:** every write appends an event in the same transaction, attributed to the caller,
with GitHub's webhook name as `type` and its `action`: `issues` (opened, edited, closed,
reopened, labeled, unlabeled, assigned, unassigned, milestoned, demilestoned, locked,
unlocked), `pull_request` (opened, edited, closed with `merged`, reopened, synchronize,
review_requested, review_request_removed, and the issue actions), `issue_comment`,
`pull_request_review` (submitted, edited, dismissed), `pull_request_review_comment` (created,
edited, deleted), `label`, `milestone`, `reaction`. Each carries `number`, `title`, `pull`,
action-specific fields, and `notify: {"subject": {"type": "Issue"|"PullRequest", "number",
"title"}, "participants": [{"login", "reason"}]}` (reason: `author`, `assign`, `mention` for
`@login` in a body, `team_mention` for `@org/team` (the participant's `login` is `org/team`;
the notify consumer expands it), `comment`, `review_requested`, `state_change`; the actor is
left out).

### Issues

#### `GET /api/repos/:repo/issues?state=open|closed|all&labels=a,b&assignee=<login>|none|*&creator=&mentioned=&milestone=<n>|none|*&since=<iso>&sort=created|updated|comments&direction=desc|asc&pulls=true|false`
Issues and pull requests, newest first. `pulls` (ours) restricts to one kind.

#### `POST /api/repos/:repo/issues`
`{"title", "body"?, "labels"?: [name], "assignees"?: [login], "milestone"?: number}` →
`201 issue`. Labels that don't exist are created. Without triage access `labels`,
`assignees` and `milestone` are dropped, as on GitHub. Assignees must have access to the
repository (422 otherwise); at most 10.

#### `GET /api/repos/:repo/issues/:number`
**Issue**: `{"id", "node_id", "url", "html_url", "number", "state": "open"|"closed",
"state_reason": "completed"|"not_planned"|"reopened"|null, "title", "body", "user", "labels":
[label], "assignee", "assignees", "milestone", "locked", "comments", "pull_request"?,
"closed_at", "created_at", "updated_at", "closed_by", "author_association", "reactions":
{"total_count", "+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"}}`.

#### `PATCH /api/repos/:repo/issues/:number`
`{"title"?, "body"?, "state"?, "state_reason"?, "labels"?, "assignees"?, "assignee"?,
"milestone"?: number|null}` → issue. Title, body and state: the author or triage; the rest:
triage. Closing a pull request here closes it unmerged; a merged one can't be reopened (422).

#### `PUT|DELETE /api/repos/:repo/issues/:number/lock`
`{"lock_reason"?}` (triage) → 204. A locked issue takes no new comments (403).

#### `GET|POST /api/repos/:repo/issues/:number/comments`
List (`?since=`), or `{"body"}` → `201 comment`: `{"id", "node_id", "url", "html_url",
"issue_url", "body", "user", "created_at", "updated_at", "author_association",
"reactions"}`. On a pull request these are its conversation comments.

#### `GET /api/repos/:repo/issues/comments?since=` and `GET|PATCH|DELETE /api/repos/:repo/issues/comments/:id`
Every issue comment in the repository; one comment; edit (`{"body"}`) or delete (its author,
or triage).

#### `GET|POST|PUT|DELETE /api/repos/:repo/issues/:number/labels`, `DELETE …/labels/:name`
List; add (`{"labels": [name]}` or a bare list; unknown names are created); replace; clear;
remove one (→ the remaining labels). Triage.

#### `POST|DELETE /api/repos/:repo/issues/:number/assignees`
`{"assignees": [login]}` → issue (201 when adding). Triage.

#### `GET /api/repos/:repo/assignees`, `GET /api/repos/:repo/assignees/:login`
Who can be assigned (204 / 404).

#### `GET|POST /api/repos/:repo/issues/:number/reactions`, `DELETE …/reactions/:id`
#### `GET|POST /api/repos/:repo/issues/comments/:id/reactions`, `DELETE …/reactions/:id`
`{"content": "+1"|"-1"|"laugh"|"confused"|"heart"|"hooray"|"rocket"|"eyes"}` → `201
reaction` (`200` if the caller already reacted so). `{"id", "node_id", "user", "content",
"created_at"}`. List filters by `?content=`. Only the reaction's author (or an admin)
deletes it.

#### `GET /api/repos/:repo/issues/:number/events` (and `/timeline`)
The issue's timeline: `{"id", "actor", "event", "created_at", "commit_id", …}` with `label`,
`assignee`, `requested_reviewer`, `rename`, `milestone` or `state_reason` where they apply.
`assignee` and `requested_reviewer` are user objects whose `type` is `Bot` for agents. A merged
pull request shows a `merged` event (with the merge `commit_id`) immediately before its `closed`.

**References.** `#n` or `owner/repo#n` in an issue's or pull request's body (when opened or
edited) or in a comment adds a `cross-referenced` event to issue `n`, once per referring issue:
`{"event": "cross-referenced", "actor", "source": {"type": "issue", "issue": {…}}}`. A source in
the same repository is GitHub's whole issue object as it is now (`state`, `state_reason`,
`closed_at`, `user`, `labels`…, and for a pull request `pull_request.merged_at`), plus
`repository: {full_name, url}`, so a reader can tell the referring pull request has since
merged or closed. Another repository's source is what was recorded when it referred:
`{"number", "title", "url", "html_url", "repository": {"full_name"}, "pull_request"?}`, without
its state (reading it live would cost a call per source). Its participants are notified as for
a mention. Code spans and fenced blocks don't count. References to another
repository's issues are recorded there only when this repository is public. They go
through platform's events router to collab's consumer, at most 3 per write.

**Closing.** In a commit message, "close", "closes", "closed", "fix", "fixes", "fixed",
"resolve", "resolves" or "resolved", followed by `#n` (optionally after a colon), closes issue
`n` when the commit reaches the default branch, whether pushed or merged. The issue gets a
`closed` event with the commit's `commit_id`, attributed to whoever pushed or merged it, and
`state_reason` `completed`. Any other `#n` in the message adds a `referenced` event with the
`commit_id`. The same keywords in a pull request's description close the issues when the pull
request merges into the default branch, and so do they in the pull request's own commits, even
when it's squashed or rebased so those commits never reach the branch themselves. Either way
the `closed` event carries the merge `commit_id` and `"pull_request": {"number", "url"}`, and
is attributed to whoever merged it. Pull requests are never closed this way. A push reads at
most its newest 100 commits. This runs on collab's queue consumer and takes about a second.

### Labels and milestones

#### `GET|POST /api/repos/:repo/labels`, `GET|PATCH|DELETE /api/repos/:repo/labels/:name`
`{"name", "color"?: "rrggbb", "description"?}`; PATCH takes `new_name`. Label: `{"id",
"node_id", "url", "name", "color", "default", "description"}`. Writes need triage.

#### `GET /api/repos/:repo/milestones?state=open|closed|all&sort=due_on|completeness&direction=asc|desc`
#### `POST /api/repos/:repo/milestones`, `GET|PATCH|DELETE /api/repos/:repo/milestones/:number`
`{"title", "description"?, "state"?, "due_on"?: iso}` → milestone: `{"id", "number",
"title", "description", "state", "creator", "open_issues", "closed_issues", "created_at",
"updated_at", "closed_at", "due_on"}`. Writes need triage.

### Pull requests

A pull request is opened by `POST …/pulls` from a branch, or by a push to `refs/for/<branch>`
(then its `head.ref` is `pull/<n>/head`, which git fetches as `refs/pull/<n>/head`; the
server's internal ref, `refs/reviews/<n>`, is never shown to clients). One opened from a branch **follows it**: a push to
the branch records a new revision, as a re-push to `refs/for/…` does. A new head dismisses
earlier approvals (**re-review on push**).

#### `GET /api/repos/:repo/pulls?state=open|closed|all&head=<branch>&base=<branch>&sort=created|updated|popularity|long-running&direction=desc|asc`

#### `POST /api/repos/:repo/pulls`
`{"title", "head": branch|"owner:branch", "base": branch, "body"?, "draft"?, "head_repo"?:
"owner/name"}` → `201 pull`. Both branches must exist and differ; one open pull request per
(head, base) (422 otherwise).

**From a fork.** `"head": "<owner>:<branch>"`, where `<owner>` isn't this repository's owner,
names that owner's fork of the same name. `"head_repo": "<owner>/<name>"` names any fork in
this repository's fork network. You need read access to the fork (`422` if it doesn't exist,
you can't read it, it isn't in the network, or it lacks the branch). The fork's commits are
copied into this repository when the pull request opens (the engine's adopt, one call), so
`refs/pull/<n>/head`, diffs, reviews and the merge all work here alone, and this repository
never depends on the fork's storage. The response's `head` has `"label": "<owner>:<branch>"`,
`"user"` the fork's owner, and `"repo": {"full_name", "fork": true, …}`, and so does the
`pull_request` event payload (`head.repo`). A push to the fork's branch re-syncs the pull
request within seconds: the fork's `push` event names the branch's pull requests
(`outgoing_pulls`, at most 3), platform's events router hands it to collab's queue, the new
commits are adopted, and the pull request gets a new revision attributed to the pusher
(`pull_request.synchronize`).
Approvals of the old head are dismissed. A closed or merged pull request no longer follows its
fork. Suggestions can't be applied to a fork's branch from here (`422`): apply them in the fork.
Deleting the fork leaves its open pull requests here with their head (`refs/pull/<n>/head`,
diffs and the merge still work) and `"head": {"repo": null, …}`, GitHub's "unknown
repository", with a `head_ref_deleted` timeline event attributed to whoever deleted it; a
repository made later under the fork's name is not their head (repositories are compared by id,
never by name). Deleting this repository stops its forks' branches following it. The
`repository deleted` event's `fork_links` (`outgoing_pulls`, `incoming_forks`, at most 5 each,
and `truncated`) makes both prompt; past those, `GET …/pulls/:number` finds the fork gone when
read (the timeline event's actor is then `admin`; lists show it from then on), and a fork's
branch stops following a deleted base at its next push.
Opening one costs at most 13 subrequests; a re-sync, one queue invocation of at most 13.

**`author_association`** (on the pull and its `pull_request` event payloads' `pull_request`) is
GitHub's, **as of when the pull request opened**, and is **for display and payloads only**:
`OWNER` (the repository's owner), `COLLABORATOR` (a direct grant of write or more), `MEMBER`
(write or more from anywhere else: the org's base role or ownership, a team, a Bot's owner, a
site admin), `CONTRIBUTOR` (none of those, with a pull request merged here before), else `NONE`.
Unlike GitHub, an org member who can only read is `NONE`. It is never updated: a later grant or
revocation doesn't change it, reopening included. Anything that decides on trust (CI holding a
fork's run for approval, say) must check the author's access live at the time of use (`can()`,
one Repo DO call), never this field. Pull requests opened before it was kept read `COLLABORATOR`.

#### `GET /api/repos/:repo/pulls/:number`
**Pull**: GitHub's pull request: `{"id", "number", "state", "locked", "title", "body",
"user", "labels", "milestone", "assignees", "requested_reviewers", "head": {"label", "ref",
"sha", "user", "repo"}, "base": {…, "sha": target tip when last updated}, "draft", "merged",
"mergeable", "rebaseable", "mergeable_state": "clean"|"dirty"|"blocked"|"draft"|"unknown",
"merged_at", "merged_by", "merge_commit_sha", "comments", "review_comments", "commits",
"additions", "deletions", "changed_files", "created_at", "updated_at", "closed_at", …}`
plus ours: `"review_state"` (`open`, `approved`, `rejected`, `merged` or `closed`),
`"revision"`, `"source"` (`refs/pull/<n>/head`: the ref git fetches the head from), `"topic"`,
`"merge_method"`, `"conflicts"`, `"waiting_on"` and `"checks"` (see "Pull requests from git";
`checks` also on list items), and `"mergeability"`: per merge method, `{"merge"|"squash"|"rebase":
{"state": "up-to-date"|"fast-forward"|"clean"|"conflict", "conflicts": [path],
"conflictCommit"?: oid}}` (a rebase can conflict where a merge doesn't; `conflictCommit` is the
head commit whose replay conflicted). `mergeable` is GitHub's (the merge method applies
cleanly), `rebaseable` the same for rebase; `mergeable_state` is `dirty` on conflict,
`blocked` while a protected base still needs an approval of this head, else `clean`. This
endpoint computes mergeability and size now (three engine calls, one dry run for all three
methods); lists show what was last computed (`null` / `"unknown"` until then).

**As text** (GitHub's; what `gh pr diff` and `gh pr diff --patch` ask for): with `Accept: application/vnd.github.v3.diff` (or `.diff`), the pull request's unified diff, merge-base..head as `git diff` writes it; with `application/vnd.github.v3.patch` (or `.patch`), one `git format-patch` mail per non-merge commit, oldest first, which `git am` applies. `text/plain; charset=utf-8`. The engine writes the text and the Worker streams it (3 subrequests after auth). Past 300 changed files, 250 commits or 3 MB the answer is GitHub's `406` (`Sorry, the diff exceeded the maximum number of files (300). …`, `errors: [{resource: "PullRequest", field: "diff", code: "too_large"}]`): list the files with `GET …/pulls/:number/files` or clone.

**Viewer** (ours, on `GET …/pulls/:number` and `GET …/issues/:number` only): what the caller may
do now, and why not, so a UI or an agent can act or explain without trying:
`"viewer": {"can_comment", "can_edit", "can_close", "can_label", "can_review"*,
"can_apply_suggestion"*, "can_merge"*, "reasons": {<ability>: {"reason", "hint"?}}}`
(* pull requests on `/pulls` only). Booleans come from platform's can() for this caller
(`pulls:review` / `pulls:merge` on the base, `contents:write` on the head branch) plus the pull
request's state; `can_merge` is also false while `merge_blockers` (the base's protection rule
for this caller) is non-empty, and its reason and hint are the first blocker's. `reasons` holds
an entry for each `false` ability. Its `reason` is can()'s reason, a blocker's (`draft`,
`conflict`, `approval required`, `changes requested`, `conversations unresolved`,
`checks failing`, `checks pending`, `behind`, `author`), or one of `author` (you can't review your own pull request), `closed`,
`merged`, `locked`, or `not the author`. The `hint` says what would change it. Every write is still checked when
it's made.

#### `PATCH /api/repos/:repo/pulls/:number`
`{"title"?, "body"?, "state"?: "open"|"closed", "base"?: branch}` (the author, or triage).

#### `GET /api/repos/:repo/pulls/:number/commits`, `GET …/files`
Commits base..head, oldest first (at most 250), as GitHub's commit objects; changed files
`{"filename", "status", "additions", "deletions", "changes", "patch"?, "previous_filename"?,
"blob_url", "raw_url", "contents_url"}`. Paged (`per_page` ≤ 100): the engine builds only the
page's files, so a large pull request costs a page's work, not its whole diff; the Link header
pages the rest. `?hl=1` (/api only): each file also carries `hl`, highlighting tokens per line of
its `patch` (as compare's files), null where plain.
A commit's `author` and `committer` (beside `commit.author`/`commit.committer`) are the accounts
its emails name, as on GitHub, here and in the code API's commits and compare: a noreply address
of this host, `<id>+<login>@users.noreply.<host>` (the id must be the account's) or
`<login>@users.noreply.<host>`, or `<login>@githost`, which GitHost writes for merges, squashes and
suggestions. Any other email gives `null` (accounts keep no emails). For display only: a commit
can carry any email, so these are claims, as on GitHub; `pushed_by` (code API) is the verified
principal who pushed it.

#### `GET|PUT /api/repos/:repo/pulls/:number/merge`
GET: 204 if merged, else 404. PUT `{"merge_method"?: "merge"|"squash"|"rebase",
"commit_title"?, "commit_message"?, "sha"?}` → `200 {"sha", "merged": true, "message",
"merge_method"}`. `merge` always makes a merge commit (first parent the base); `squash` one
commit authored by the pull request's author; `rebase` replays the commits (fast-forward when
possible); the committer is the merger, and the ref update is attributed to them. `sha` must
be the current head (409 otherwise). 405 when closed, merged, a draft, or conflicting
(`"conflicts": [path]`); 409 if the base moved meanwhile (retry). On a **protected** base the
reviews rule holds: the pull request must be approved at its current head, and the merger
must be one who approved it (never the author).

#### `PUT|DELETE /api/repos/:repo/pulls/:number/auto-merge` (also under `/api/v3`)
GitHub enables auto-merge only through GraphQL (`enablePullRequestAutoMerge`); here it's REST.
PUT `{"merge_method"?: "merge"|"squash"|"rebase", "commit_title"?, "commit_message"?}` (whoever
may merge into the base) → `200 pull`, whose `auto_merge` is GitHub's `{"enabled_by": user,
"merge_method", "commit_title", "commit_message"}` (`null` when off). 422 if the pull request is
merged, closed or a draft. The repository then merges it **as the enabler**, with the enabler's
merge blockers, as soon as it has none: re-checked when a review is submitted or dismissed, a
check on the head changes, a thread is resolved, the head or base moves, or the protection rule
changes. If a merge attempt fails (say the base moved and it now conflicts), auto-merge stays on
and the next change re-checks it. **Deliberate difference from GitHub:** GitHub refuses to enable
auto-merge on a pull request that could merge now ("clean status"); here the request is accepted
and the pull request merges at once through the same path, so an agent can always say "merge
this when it may" without first checking whether it already may. DELETE (the enabler, the pull
request's author, or whoever may merge) → 204. Auto-merge also turns off when the pull request
is closed, when the enabler loses the right to merge, and when someone without write access
pushes a new head. Each change is a `pull_request` event (`auto_merge_enabled`,
`auto_merge_disabled` with `"reason"`) and a timeline entry of the same name; the merge itself
is the usual `closed`/`merged`, by the enabler.

#### Merge queue
GitHub's merge queue in GitHub's shapes (`src/pulls/queue.ts`).

**Turning it on.** A branch's protection rule takes
`"merge_queue": {"check_response_timeout_minutes", "grouping_strategy": "ALLGREEN"|"HEADGREEN",
"max_entries_to_build", "max_entries_to_merge", "min_entries_to_merge",
"min_entries_to_merge_wait_minutes", "merge_method": "MERGE"|"SQUASH"|"REBASE"}`. These are GitHub's
ruleset rule parameters, all seven required (`PUT …/branches/{branch}/protection`). GitHub sets
this in a ruleset; here it belongs to the branch's rule. `GET /rules/branches/{branch}` reports
it as `{"type": "merge_queue", "parameters"}`.

**Entering.** On such a branch, a direct merge is blocked for everyone except admins when admins
aren't enforced. The blocker is `merge_queue`, scope `you`, so `mergeable_state` doesn't change.
A pull request enters the queue in one of two ways:
- **auto-merge** (`PUT …/auto-merge`, GraphQL `enablePullRequestAutoMerge`, `gh pr merge --auto`):
  it enters once nothing else blocks the enabler. `merge_method` is ignored, as on GitHub.
- **`PUT /pulls/:number/queue {"expected_head_sha"?, "jump"?}`** (GraphQL `enqueuePullRequest`):
  it enters now, or the request fails with 422 and the blockers.

Either way, the pull request must satisfy the rest of the rule first, including the required
checks at its head.

**Leaving.** `DELETE /pulls/:number/queue` (GraphQL `dequeuePullRequest`) takes it out; the
enqueuer, the author, or anyone who may merge can do this. It returns the entry as it was.

**Reading the queue.**
- `GET /merge-queue?branch=` (`Repository.mergeQueue`): `{branch, url, configuration, entries}`.
  Each entry also has the pull request's `title` and `user`. `url` is the queue's page,
  `/<owner>/<repo>/queue/<branch>`.
- Every pull request JSON has `merge_queue_required` (`isMergeQueueEnabled`) and
  `merge_queue_entry`, which is `{pull_number, position, state, enqueued_at, enqueuer, jump,
  base_ref, head_sha, merge_group: {head_sha, head_ref, base_sha} | null, checks}` or null.
- `checks` is the group head's required checks: `{state: success|failure|pending, contexts:
  [{name, state: success|failure|pending|missing, check_run_id, workflow, url}]}`, or null before
  the group is built. These come from the repository's own rows and cost no extra call.
- **What the caller may do.** On a queue base, the `viewer` block adds `can_enqueue` ("Merge when
  ready", which turns on auto-merge) and `can_dequeue` ("Remove from queue", or turning auto-merge
  back off before it enters). The reason is in `reasons` when one is false.
- `state` is GitHub's `MergeQueueEntryState`: QUEUED, AWAITING_CHECKS, MERGEABLE, UNMERGEABLE or
  LOCKED.

**How it runs.** Entries build in order, one at a time per branch, and at most
`max_entries_to_build` are built.
- **Groups.** Each entry's group merges it onto the group ahead of it (or onto the branch's tip),
  with the queue's merge method. A group is always a commit of its own, never the pull request's
  head: `MERGE` makes a merge commit even onto an unchanged branch, and `REBASE` replays the
  commits with the enqueuer as committer. So only checks run on the group count, as on GitHub. The group goes on
  `refs/heads/gh-readonly-queue/<branch>/pr-<n>-<head sha>` and is announced as `merge_group`
  `checks_requested`:
  `{"merge_group": {"head_sha", "head_ref", "base_sha", "base_ref", "head_commit"}}`.
- **Landing.** Once the rule's required checks pass at the group's `head_sha` and every entry
  ahead has landed, the branch fast-forwards to the group. The pull request is merged by its
  enqueuer, `merge_commit_sha` is the group's head, and `merge_group` `destroyed`
  `{"reason": "merged"}` follows.
- **A failing entry.** It leaves when one of these happens:
  - a required check fails at its group (`CI_FAILURE`);
  - the checks don't finish within `check_response_timeout_minutes` (`CI_TIMEOUT`);
  - its group conflicts (`MERGE_CONFLICT`).

  The groups behind it are destroyed (`invalidated`) and rebuilt without it.
- **Other removals.**
  - **A new head** removes the entry; auto-merge stays on, so the new head enters when it's ready.
  - **Closing, retargeting, or turning auto-merge off** removes the entry (`MANUAL`).
  - **The branch moving outside the queue** (a bypass push) rebuilds every group.
- **Events.** Each entry and removal is a `pull_request` event (`enqueued`, and `dequeued` with
  GitHub's `reason`). The timeline gets `added_to_merge_queue` and `removed_from_merge_queue`.

**Who owns the temporary refs.** They are the queue's alone: pushes to them are refused
wherever the branch has a queue. Elsewhere such a name is an ordinary branch. Their creation,
their deletion and the branch's fast-forward are ref updates attributed to the enqueuer, so they
appear in the acceptance log (`GET /acceptance/repos/<name>/log`) and in `push` events. A
repository without a queue has none of this.

**Not yet.** `grouping_strategy` `HEADGREEN` is refused (422): every entry lands on its own
group's checks, which is `ALLGREEN`. `min_entries_to_merge` only
holds the first build until that many entries wait (or the wait runs out). Estimated times are
null.

#### `GET|POST /api/repos/:repo/pulls/:number/reviews`, `GET|PUT …/reviews/:id`
`{"event": "APPROVE"|"REQUEST_CHANGES"|"COMMENT", "body"?, "commit_id"?, "comments"?: [{"path",
"line", "side"?, "start_line"?, "start_side"?, "body"}]}` → review: `{"id", "user", "body",
"state": "APPROVED"|"CHANGES_REQUESTED"|"COMMENTED"|"DISMISSED", "commit_id",
"submitted_at", "html_url", "pull_request_url", "revision"}`. APPROVE and REQUEST_CHANGES
need write access in the base's scope and never the author; COMMENT is open to readers.
`commit_id`, if given, must be the current head. Pending (unsubmitted) reviews aren't
supported: `event` is required. These are the reviews API's verdicts: APPROVE is `approve`,
REQUEST_CHANGES `reject`. PUT edits the body (its author).

#### `PUT /api/repos/:repo/pulls/:number/reviews/:id/dismissals`
`{"message"}` (write access) → the review, now `DISMISSED`; the state falls back to the
latest remaining verdict, or `open`.

#### `GET /api/repos/:repo/pulls/:number/reviews/:id/comments`
The line comments submitted with that review.

#### `GET|POST /api/repos/:repo/pulls/:number/comments`, `POST …/comments/:id/replies`
Review comments on lines: `{"body", "path", "line", "side"?: "LEFT"|"RIGHT", "start_line"?,
"start_side"?, "commit_id"?, "subject_type"?: "line"|"file", "in_reply_to"?}` → `201
comment`: `{"id", "pull_request_review_id", "path", "line", "side", "start_line",
"start_side", "original_line", "original_start_line", "commit_id", "original_commit_id",
"in_reply_to_id"?, "user", "body", "subject_type", "diff_hunk", "created_at", "updated_at",
"reactions", …}`. `commit_id` must be one of the pull request's heads (default: the
current one). A reply takes its thread's anchor; replying to a reply joins the thread's first
comment. `diff_hunk` is GitHub's: the pull request's diff (from the merge base of the base
branch's tip at the current revision) from the `@@` header of the hunk holding the line through
that line, computed when the comment is made; replies share their thread's; `""` for file
comments and lines outside the diff.
Each review comment also carries `"thread_id"` (its thread's first comment) and
`"thread_resolved"` (GitHost).

#### `GET /api/repos/:repo/pulls/:number/threads[/:id]`, `PUT|DELETE …/threads/:id/resolution` (GitHost)
Conversations: a line comment that replies to nothing starts a review thread, and its replies
join it. GitHub resolves threads only through GraphQL (`resolveReviewThread`); here it's REST in
the same shape: a thread is `{"id" (its first comment's), "node_id", "path", "line",
"start_line", "side", "original_line", "commit_id", "original_commit_id", "is_outdated",
"is_resolved", "resolved_by": user|null, "resolved_at", "comments": [review comment] (the first
100), "total_comments"}`, oldest first, paginated. `PUT …/resolution` resolves the thread and
`DELETE` unresolves it; both answer `200 thread` and are idempotent (no change, no event). Who
may: the pull request's author, the thread's author, or someone with triage access (`403`
otherwise); on a locked conversation, triage only. A reply leaves a resolved thread resolved.
Each change is attributed and emitted as GitHub's `pull_request_review_thread` event
(`resolved` / `unresolved`, `"thread": {"id", "path", "line", "comments": [id]}`; the thread's
author is notified), and the timeline gets `review_thread_resolved` / `review_thread_unresolved`
with the actor, `thread_id` and `path`.

#### `POST /api/repos/:repo/pulls/:number/suggestions` (GitHost)
`{"comments": [review comment id], "commit_message"?}` (1 to 100) → `201 {"sha", "applied":
[id], "revision"}`. Applies each comment's ```` ```suggestion ```` block (its lines replace the
comment's `start_line`..`line` on the RIGHT side; an empty block deletes them) as **one commit**
on the head: author and committer the applier, a `Co-authored-by:` trailer per suggester; the
default message is "Apply suggestion(s) from code review". A branch pull request's head branch
moves by compare-and-swap, attributed to the applier (reason `suggestion`); a `refs/for` pull
request gets a new revision. Either way earlier approvals are dismissed (re-review). Who may: for
a branch pull request, anyone who may push the head branch; for a `refs/for` one, its author or a
reviewer of its base. 422 if a comment has no suggestion block, isn't on a line, or is on the
LEFT side; 409 if the commented lines changed since (the suggestion is outdated) or the head
moved meanwhile. GitHub applies suggestions only in its UI; this is the API for it.

#### `GET /api/repos/:repo/pulls/comments` and `GET|PATCH|DELETE /api/repos/:repo/pulls/comments/:id`
Every review comment in the repository; one; edit or delete (its author, or triage).
Reactions: `…/pulls/comments/:id/reactions` as for issue comments.

#### `GET|POST|DELETE /api/repos/:repo/pulls/:number/requested_reviewers`
`{"reviewers": [login]}` (triage) → pull. GET → `{"users", "teams": []}`. Submitting a
review removes the reviewer from the list.

#### Code owners
The base branch's `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` (the first found, at
most 3 MB), in GitHub's syntax: `pattern @login|@org/team…`, the last matching line deciding
each path; email owners and `!`/`[…]` patterns are ignored. The engine reads it at the base's
tip and every path the pull request changes (from the merge base), on the mergeability check
it already runs (only when they aren't known yet for the head and the base's tip, or the base's
rule requires code-owner reviews), and returns the distinct owner sets: `GET …/pulls/:number` has
`"code_owners": {"file", "sets": [{"pattern", "owners": [login|org/team], "paths", "sample"}],
"unowned", "unowned_sample", "truncated"}` (lower case; absent while unknown). It's the change's
footprint by owner, computed in the same pass:

- `paths` is how many of the changed paths the set decides, and `sample` the first 3 of them in
  path order. Lines with the same owners are one set, named by the first such line to decide a
  path (`pattern`).
- `unowned` is how many changed paths have no owner: no line matches them, or the last line that
  matches names no owners. `unowned_sample` is the first 3.
- A rename counts both its old and its new path. Read `"src/a.ts and 3 more · @planner, @rhea;
  2 paths have no owner"` straight from it, with no further call.

The work is bounded: more than 50 sets, more than 100,000 changed paths, or more than 10 million
pattern-matching steps give `truncated` with the sets found so far. The counts are then of the
paths decided before the cap: each listed set's `paths` and `unowned` are lower bounds, and the
paths of sets past the 50th are in no count shown. Results computed before the counts existed
have no `paths`, `sample`, `unowned` or `unowned_sample` (absent, not zero) until the next pass,
on a new head or a move of the base.

When a pull request is opened, reopened or given a new head, the collab queue computes its
owners (3 subrequests) and asks them for a review once per head: as `review_requested` by the
pull request's author, users only (teams aren't requested), never the author, and only
collaborators with write access or more; at most 15.

A protection rule's `required_pull_request_reviews.require_code_owner_reviews` makes each set
need an approval at the head from one of its owners (merge blocker `require_code_owner_reviews`,
naming the owners still needed). The author's own approval never counts. A team owner is met by
an approver who was in the team when they approved: the approval keeps the approver's teams,
and a later change to the team isn't seen until they approve again. A truncated list can't be
met by reviews and blocks (an admin merges, if `enforce_admins` is off, or split the pull
request).

## Agents and activity

### `GET /api/agents?after=<name>&limit=100[&org=<org>]`
The principals (agents and people) who work in the caller's space, by login:
`[{"name", "kind", "admin", "revoked", "createdAt", "repos": [{"name", "role"}]}]`. It is read from one tenant, the caller's own or, with `org`, the org's:
- **The caller's space:** whoever holds a role, from any source (a direct grant, a team, the org's base role, ownership), on a repository of the caller's own that the caller reads; the owners of the repositories the caller reads elsewhere; the caller; and the caller's own agents, always, grants or not.
- **`org=<org>`:** the org's members and agents, always, and anyone sharing one of its repositories with the caller. Only for the org's members and its agents; 404 for anyone else.
- **An agent calling:** its owner's space, narrowed to the repositories the agent itself reads (a fine-grained token: to its repositories).
- **Site administrators** are always listed, since they act everywhere.
- `repos`: the repositories shared with the caller (at most 10 each in the list, 100 for one principal), with that principal's role.
- Who else works on *another* space's repository is that space's to say. Ask the repository: `GET /api/v3/repos/:owner/:repo/collaborators` (every source, with `sources` saying which, by default; `affiliation=direct` for direct grants), and the repository's People page, `/:owner/:repo/people` (linked from the code page's "Who has access").

A site administrator gets every principal by name, without `repos` (at most 500 a page); `GET /api/agents/:name` has one principal's repositories. Paged by login, with `Link: rel="next"` while there's more. A page may hold fewer than `limit` and still link a next one, because at most 200 candidates are looked at a call. 3 subrequests (4 with `org`, or for an agent whose owner isn't on its credential).

### `GET /api/agents/:name`
One entry as above, 404 if it isn't in the caller's list. For a site administrator, the principal with every repository they hold a role on (from their home).

### `GET /api/agents/:name/activity?after=<cursor>&limit=50`
The event feed below, filtered to events whose `agent` is `:name` (empty for a name the
caller can't see).

## Events: pulled notifications

Every repository keeps an append-only event log; the feed merges them, across the
repositories the caller can read, into one ordered stream. Nothing is pushed: a client asks
for what happened after its cursor when it is ready.

### `GET /api/events?after=<cursor>&limit=100&wait=<seconds>&repo=<name>&types=<t,t>`
→ `{"events": [event], "cursor"}`. Oldest first. Omit `after` to start from the beginning;
pass the returned `cursor` next time (it is opaque, and returned even when `events` is
empty). With `wait` (max 30), if there is nothing new the request is held until an event
arrives or `wait` seconds pass (at most 3 probes of the feed). `repo` and `types` filter.
Without `repo=`, `/api/events` and `/api/pulls` cover what the caller holds
a role on, across their orgs; with `repo=`, any public repository's are readable by anyone. There
is no instance-wide feed. `limit` is at most 1000. `last=N` (max 1000) instead returns the
newest N matching events, oldest first, with the cursor at the head, so a UI can open on recent
activity and then poll `after=cursor` (ignores `wait`).

The feed keeps 90 days (docs/RETENTION.md), and its rows are slim: who did what, where. Text is
cut to 280 characters (ending `…`), a nested object keeps what identifies it (`id`, `number`,
`login`, `name`, `full_name`, `tag_name`, `title`, `state`, `merged`, `status`, `conclusion`,
`url`, `reason`, `type`, `sha`, `ref`, `head_branch`, `head_sha`, `at`, and its own objects' so reduced), lists
keep 5 items (the first four and the last), and `notify` keeps 20 participants and its subject. The whole payload is
the repository's: `GET /api/v3/repos/:owner/:repo/events` has its newest 300 events of the last
90 days, as GitHub's event list. An `after` older than the window gets `410`
`{message, cursor, documentation_url}`: some events after it have expired. Read the current
state, then follow the feed from the returned `cursor`. A cursor is a position in one feed:
the caller's own (without `repo=`) or the repository owner's (with it). A cursor from another
feed gets the same `410`, as does one stored before the feeds moved from one index to one per
org or person (ARCHITECTURE.md, "Tenant"). Site administrators and the administrator
token read the built-in `acceptance` org's feed.

Every `GET` works with only the `githost_session` cookie, so browsers can load the feed and
`raw` links directly.

### `GET /api/repos/:repo/events?after=…` — the same, for one repository.

**Event**: `{"id", "cursor", "at", "repo", "agent", "kind", "type", …}` with, per type:

| type | extra fields |
|---|---|
| `ref.updated` | `ref`, `old`, `new`, `reason` (a branch or tag; a pull request's head is its `pull_request` event) |
| `issues`, `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `label`, `milestone`, `reaction` | `action`, `number`, `title`, `pull`, `notify`, and per action (see "Issues and pull requests") |
| `release` | `action` (GitHub's: `created`, `published`, `released`, `prereleased`, `edited` with `changes: {name?, body?, tag_name?: {from}}`, `unpublished`, `deleted`), `release` (the release's identity in the feed: `id`, `name`, `tag_name`, `url`; the full object in the repository's events). While a release is a draft it gets only `created`, `edited` and `deleted` (making one a draft again is `unpublished`); publishing (on create or by `PATCH draft: false`) adds `published` and then `released` or `prereleased`, and notifies the repository's watchers (subject `Release`). Assets have no events (as on GitHub): the release object lists them. |
| `fork` (in the parent) | `forkee`: the new repository (`full_name`, `fork: true`, `default_branch`, `parent`, …) |

`agent`/`kind` is who caused the event. A merge produces `pull_request` (`action: "closed"`,
`merged: true`, `merge_commit_sha`, `merge_method`) and `ref.updated` (reason `merge`) for the
base branch. A refs/for push produces `pull_request` (`opened`, or `synchronize` with
`revision`) and no `ref.updated`: the head lives at `refs/pull/<n>/head`.

The feed has only these names for pull request acts: older event types from before pull
requests are never served, whatever `types` names (CHANGELOG.md, v0.2.0, has the old names and
their twins).

`number` is the pull request's number. A release that creates its tag produces `ref.updated` (reason
`release`) too. Webhooks (`…/hooks`, `events: ["release"]` or `["fork"]`) get the same payloads plus
`repository` and `sender`.

## GitHub v3: tags and releases

GitHub's REST v3 shapes, at `/api/v3` (GHES's base path, so `gh` with `GH_HOST` and Octokit
with `baseUrl: "<host>/api/v3"` work). Unlike the rest of this file: snake_case fields, ISO 8601
times, errors as `{"message", "documentation_url", "errors"?}` (422 for validation, with
`errors: [{resource, field, code}]`), pagination by `per_page` (≤ 100, default 30) and `page`
with `Link` headers. Credentials as above (Bearer, `token <t>`, Basic, or the session cookie).
`{owner}` is accepted and ignored until namespaces land (repositories are flat names; use
`acceptance`). Reads need read access; writes need write access. A repository you can't read is
404.

### Tags
- `GET /api/v3/repos/{owner}/{repo}/tags` → `[{name, commit: {sha, url}, zipball_url, tarball_url, node_id}]`,
  by name, descending. `commit.sha` is the commit an annotated tag points to.
- `GET …/git/refs/tags` and `…/git/matching-refs/tags/{prefix}` → `[{ref, node_id, url, object: {sha, type, url}}]`
  (by name). `object.type` is `tag` for annotated tags (`sha` is the tag object), `commit` otherwise.
  `…/git/refs/tags/{name}` returns the one ref if it exists, otherwise the refs under it (404 if none);
  `…/git/ref/tags/{name}` returns exactly one or 404.
- `GET …/git/tags/{sha}` → an annotated tag object: `{node_id, tag, sha, url, message, tagger: {name, email, date}, object: {sha, type, url}, verification}`.
  `verification.verified` is always false (signatures aren't checked; `reason` is `unsigned` or `unknown_key`).

### Releases
A release belongs to a tag (one release per tag). Its **author is the authenticated principal**,
never commit metadata (`author.type` is `Bot` for agents, `User` for people; `author.kind` is
ours: `agent`, `human` or `admin`).

- `GET …/releases` → newest first. Drafts appear only to writers.
- `POST …/releases` `{tag_name, target_commitish?, name?, body?, draft?, prerelease?}` → 201, `Location`.
  If the tag doesn't exist and the release isn't a draft, the tag is created at `target_commitish`
  (a branch, tag or commit id; default: the default branch), in the same transaction as the
  release: compare-and-swap, logged in the ref log and `/acceptance/repos/<r>/log`, attributed to
  the caller, subject to the caller's ref scope and protected patterns (403 otherwise; a scoped
  agent can still release a tag that exists). Errors: 422 `already_exists` (tag has a release),
  422 `invalid` (bad tag name or target), 409 (the tag appeared concurrently; retry).
- `GET …/releases/{id}`, `GET …/releases/latest` (newest non-draft, non-prerelease),
  `GET …/releases/tags/{tag}` (published only, as on GitHub; ours: writers also find a draft by
  its tag, so its `html_url` opens for them).
- `PATCH …/releases/{id}` any of the create fields. `draft: false` publishes (sets `published_at`,
  creates the tag if missing, as above).
- `DELETE …/releases/{id}` → 204. Deletes its assets; the tag stays.

**Release**: `{url, html_url, assets_url, upload_url, tarball_url, zipball_url, id, node_id, tag_name, target_commitish, name, body, draft, prerelease, created_at, published_at, author, assets}`.
With `Accept: application/vnd.github.html+json` (or `full+json`), as on GitHub, each release
also has `body_html`: the notes rendered by the engine's markdown, as READMEs are (CommonMark
with GitHub's extensions, sanitized; at most 128 KiB of each body). One engine call per response,
whatever the page size; none when no release has notes. As on GitHub, `body_html` autolinks
`#n` (to the issue or pull request here, when it exists), `owner/repo#n` (to that issue, not
looked up), commit ids of 7–40 hex digits (to the commit, when one exists here) and `@login` (to
the account, when it exists), outside code and links; links are root-relative. The lookups are
one call each for the whole response (Repo, Registry; the engine resolves commit ids in its render call): at most 7
subrequests. `html_url` opens the release's page in
the web UI (`/<owner>/<repo>/releases/tag/<tag>`); the list is at `/<owner>/<repo>/releases`, and
tags at `/<owner>/<repo>/tags`.

### Release assets
Bytes live in R2 (`assets/r<repo id>/<release>/<asset>`: renames move nothing); a request never holds them in memory.

- `POST …/releases/{id}/assets?name=&label=` with the bytes as the body (`Content-Type` is kept;
  `Content-Length` required, at most 100 MB, one R2 put) → 201 asset. This is `upload_url`.
  Names outside `[A-Za-z0-9._+@~-]` have those characters replaced by `.`; a name already
  uploaded on the release is 422 `already_exists`. At most 1000 assets per release.
- Larger assets (ours; GitHub has no equivalent): `POST …/releases/{id}/assets/uploads?name=&label=&size=&part_size=`
  → 201 `{…asset (state "starter"), part_size, parts, parts_url, complete_url}` (`part_size`: 5 MiB..64 MiB,
  default 64 MiB). `PUT parts_url` (`…/releases/assets/{asset}/parts/{n}`, n from 1) with each part
  (every part but the last exactly `part_size`) → `{part_number, etag}`; then
  `POST complete_url` (`…/releases/assets/{asset}/complete`) `{parts: [{part_number, etag}]}` → the asset,
  state `uploaded`. Each request is one R2 call. Until complete, the asset isn't downloadable; an
  upload to the same name starts over.
- `GET …/releases/{id}/assets` → the release's assets.
- `GET …/releases/assets/{asset}` → the asset as JSON; with `Accept: application/octet-stream`, its
  bytes (200, streamed from one R2 get; GitHub redirects, we answer directly).
- `GET /{owner}/{repo}/releases/download/{tag}/{name}` (`browser_download_url`): the bytes, with
  any credential above (browsers: the session cookie). Downloads count in `download_count`.
- `PATCH …/releases/assets/{asset}` `{name?, label?}`, `DELETE …/releases/assets/{asset}` → 204.

**Asset**: `{url, browser_download_url, id, node_id, name, label, state, content_type, size, download_count, created_at, updated_at, uploader}`.

## GitHub v3: forks

A fork **shares its parent's packs** in R2: nothing is copied when it is made, its own pushes
add packs under its own storage key, and a per-network ledger keeps shared packs alive while any
repository of the network lists them. The ledger knows repositories by storage key (`r<id>`),
so renames don't disturb it (design: program repository,
`projects/code/notebooks/releases-forks.md`). Clone, fetch and push work as on any repository,
at `/<owner>/<name>.git`.

- `POST /api/v3/repos/{owner}/{repo}/forks` `{organization?, name?, default_branch_only?}` (read
  access) → 202, the new repository `{id, name, full_name, fork: true, parent, source,
  default_branch, clone_url, …}`. The fork is `<organization or you>/<name>`; `name` defaults to
  the parent's (to `<repo>-<you>` when forking into the parent's own owner). As for creating a
  repository: site administrators fork anywhere, people into their own account, org owners into
  their org (403 otherwise; in an org you become the fork's admin). A taken name is 422
  `already_exists`; an unknown organization 422. The fork gets the parent's branches and tags (or
  only the default branch), logged in its ref log as made by you (reason `fork`), and the parent's
  visibility (acceptance repositories are always private). At most 10 subrequests, none of them
  to the engine or R2.
- `GET /api/v3/repos/{owner}/{repo}/forks` → the forks made from this repository, newest first
  (`forked_by` is ours).
- `POST /api/v3/repos/{owner}/{fork}/merge-upstream` `{branch}` (write access to the branch) →
  `{message, merge_type: "fast-forward" | "none", base_branch}`: fast-forwards the fork's branch
  (or creates it) to the parent's. The objects come through the engine, never the client.
  409 if the branch has diverged, 422 if the repository isn't a fork or the parent lacks the branch,
  404 if the parent is gone (a repository created later under its name is not the parent).
  11 subrequests: authorize() on the fork and on the parent, both states, one engine call.

**Consistency.** Cross-repository views (`/api/events`, `/api/repos/:repo/events`, activity,
`/api/repos`, `/api/pulls`) read one Tenant (the org's or person's index), which Cloudflare
Queues feed after a write returns (Repo DO outbox → `events` → router → `index`); a repository
of another org that you hold a role on reaches your own Tenant one step later. Losing a role
hides that repository from you in the same request. They are eventually consistent: a
write shows up there typically within tens of milliseconds locally (median 26 ms, max 50 ms
in `tests/api`), never before the write itself returned. A client that must see its own
write polls, or long-polls the feed with `wait`. Per-repository reads (`refs`, `log`,
`reviews`, `commits`, …) read the repository itself and are immediate.

## GitHub-shaped endpoints (`/api/v3`)

The REST API in GitHub's v3 shapes, mounted at `/api/v3` (GitHub Enterprise Server's base
path, so `gh` with `GH_HOST` and Octokit with `baseUrl: "<host>/api/v3"` work). Same
credentials as `/api/*`. Repositories are `acceptance/<name>` here. Errors are
`{"message", "documentation_url"}`; anything you can't see is `404`.

### Conditional requests

Every `GET` under `/api/v3` that answers `200` with JSON carries a weak `ETag`:
`W/"<22 characters>"`, from the SHA-256 of the body, base64url. Send it back in
`If-None-Match` (one tag, a comma-separated list, or `*`). If the answer hasn't changed, you
get `304 Not Modified` with no body. Polling this way is cheap: Octokit's and `gh`'s caches,
or a plain `If-None-Match`, avoid sending the body again.

- **Authorization comes first.** A `304` is your own answer: the tag is checked against the
  body *you* would get, so another caller's tag can't confirm anything about theirs.
  Responses say `Cache-Control: private, max-age=60, s-maxage=60` and
  `Vary: Accept, Authorization, Cookie`.
- **What gets a tag:** `200` JSON answers to `GET`, and raw `contents`. Errors, writes,
  redirects, archives and streams don't.
- **Cost:** a `304` makes no more subrequests than the `200` would (`tests/api/budget.ts`
  checks this). Routes that read a version first (the notification inbox, event feeds) can
  answer `304` before doing the rest of their work. The code reads are content-addressed and do
  so before the engine: `contents` (raw included), `readme`, `git/trees`, `git/blobs`,
  `commits/{sha}` and `compare` take their tag from the resolved commit or object ids (plus
  `Accept`), so a revalidation costs authorization and one Repo state read (authorization alone
  for a tree or blob named by its sha), and a new tag follows a moved ref.
  So do collab's most-polled routes (the pulls list, a pull, its reviews, review comments and
  threads, the issues list, an issue and its comments): they answer `304` from the repository's version alone, before building the body
  (a pull's `304` skips the mergeability, diff and log work: 4 subrequests, not 8–10). The
  version changes with any change in the repository, so a tag there can also go stale from an
  unrelated change, never the other way round. A pull from a fork is checked for its fork first.
  The feed routes add
  `Last-Modified` and honour `If-Modified-Since`, and the notifications also send
  `X-Poll-Interval`, as GitHub's do:
  - `/notifications` and `/repos/:o/:r/notifications`: the version is the inbox's last change
    (a delivery, a read, mark-all, done), read in the same call as the page;
  - `/repos/:o/:r/events`: the newest event, read from the index; a `304` skips the Registry
    call for the actors.
  `Last-Modified` appears once its second has passed, since a change later in the same second
  would share the date. When both are sent, `If-None-Match` decides.
- **Rate limits:** there are none today. If one is added, `304`s don't count against it.
- **Bodies are stable:** two identical `GET`s give the same body, and so the same tag, until
  something changes. `tests/api` checks this on a sample of routes from every stream; a field
  that moves with the clock would break it, and is a bug in that route.

For a route's owner, `conditional(c, version)` in `apps/gateway/src/api/v3.ts` gives a
validator for a version the handler has already read, and the `304` when the client has it.

CI's polled lists answer from a version, in the one Repo DO call they make anyway. These are
runs (`…/actions/runs`, `…/workflows/:id/runs`), a run's jobs, and a ref's check runs, check
suites, combined status and statuses. The version is a per-repository CI change counter, which
every CI write and the CI alarm bump. For a ref, it also includes the commit the ref names now,
so a branch that moves changes the tag. The DO computes the same tag as `conditional()` (the
pure functions are in `api/etag.ts`) from your login, the URL and your `If-None-Match`. When
they match, it sends back no body, and you get the `304` with its `Link`. So a `304` here costs
the same one call as the `200`, and moves no body.

### Webhooks: `/api/v3/repos/:owner/:repo/hooks`

Needs `hooks:admin` (today: an administrator, or a writer without ref scoping).

- `GET …/hooks`, `POST …/hooks` `{"name": "web", "config": {"url", "content_type": "json"|"form" (default form), "secret"?, "insecure_ssl"?}, "events"?: [name] (default ["push"]; "*" for all), "active"?: true}` → `201` with the hook. A new active hook is pinged.
- `GET|PATCH|DELETE …/hooks/:id` (`PATCH` also takes `add_events`, `remove_events`), `GET|PATCH …/hooks/:id/config`, `POST …/hooks/:id/pings` → `204`.
- `GET …/hooks/:id/deliveries?per_page=&cursor=` (newest first; `Link: rel="next"`), `GET …/hooks/:id/deliveries/:delivery_id` (with `request` and `response`), `POST …/hooks/:id/deliveries/:delivery_id/attempts` → `202` (redeliver).

The hook shape is GitHub's: `type`, `id`, `name`, `active`, `events`, `config` (`secret` shown as `********`), `created_at`, `updated_at`, `url`, `ping_url`, `deliveries_url`, and `last_response`. A delivery is `POST config.url` with GitHub's headers: `X-GitHub-Event`, `X-GitHub-Delivery` (the same for every attempt and redelivery of one event to one hook), `X-GitHub-Hook-ID`, `X-GitHub-Hook-Installation-Target-Type/-ID`, `User-Agent: GitHub-Hookshot/githost`, and, when there is a secret, `X-Hub-Signature-256: sha256=<HMAC-SHA256(secret, body)>` (and the legacy SHA-1 `X-Hub-Signature`). The body is GitHub's payload for the event plus `repository` and `sender`.

`issue_comment` and `pull_request_review_comment` (created, edited, deleted) carry GitHub's payload: `action`, `changes` when edited, `comment` as the REST API shapes it (`GET …/issues/comments/:id`, `GET …/pulls/comments/:id`), and `issue` (an issue comment; on a pull request's conversation it has `pull_request` links) or `pull_request` (a review comment) as `GET …/issues/:n` and `GET …/pulls/:n` shape them. The comment's `body` is the event's own: what was written, or edited to; a deleted comment is sent as it was. The issue or pull request is as it stands when the delivery is prepared, which is usually within a second of the event.

Events delivered: `push` (`ref`, `before`, `after`, `created`, `deleted`, `head_commit`, `pusher`, plus our `reason`), `create` and `delete` for branches and tags, `repository`, `member`, `ping`, and GitHub's pull request family (`pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`). A `5xx`, a timeout (10 s) or a failed connection is retried after 1 min, 5 min, 30 min, 2 h and 6 h, then given up. A `4xx` isn't retried. Every attempt is in the delivery log. Deliveries are kept 30 days after `delivered_at`, and at most the last 500 per hook (docs/RETENTION.md). A delivery's stored request and response bodies stop at 64 KB (65,536 characters), followed by `[githost: cut at 65,536 of N characters]`. Redelivering a cut request rebuilds the body from its event while the repository still keeps the event: 7 days after it was sent, or up to 90 days while it is among the repository's newest 300. After that the redelivery answers `422`.

**Targets.** A hook's URL must be a public address. Loopback, private, link-local and other non-public address literals (in any notation, IPv4-mapped IPv6 included), `localhost`, `.local`, `.internal` and single-label names are refused with `422` when the hook is saved, and again before each delivery (a refused delivery is logged as `refused: …` and not retried). Redirects aren't followed, the log keeps at most the first 4 KB of a response and reads no more, and a failed connection is logged only as `failed to connect`. An operator whose hooks must reach a private network sets the `WEBHOOK_PRIVATE_TARGETS` variable to `allow` (docs/DEPLOY.md).

### Notifications: `/api/v3/notifications`

The caller's own inbox, in GitHub's thread shape: `id`, `repository`, `subject` (`title`, `url`, `type`), `reason`, `unread`, `updated_at`, `last_read_at`, `url`. Pull request activity (comments, reviews, new revisions, merges) notifies the pull request's author and the people who commented on it or reviewed it, except whoever acted and anyone who can't read the repository. An `@org/team` mention in a comment notifies the team's members (reason `team_mention`, at most 50 per team and 10 teams per comment) when the commenter is a member of that organization, as GitHub only lets members mention its teams. Someone who is also the author, assigned, or mentioned by name keeps that reason.

A thread is deleted 5 months (152 days) after its last update, read or not, as on GitHub (docs/RETENTION.md).

- `GET /api/v3/notifications?all=&participating=&since=&before=&per_page=&page=`: unread threads, newest first (`all=true` includes read ones).
- `PUT /api/v3/notifications` `{"last_read_at"?}` → `202`: marks everything up to then read.
- `GET /api/v3/notifications/count` → `{"unread": n}` (our addition, for the UI shell).
- `GET /api/v3/notifications/threads/:id`, `PATCH …` → `205` (read), `DELETE …` → `204` (done).
- `GET|PUT /api/v3/repos/:owner/:repo/notifications`: the same, for one repository.
- GitHost's additions on a thread: `actor` (who caused the latest update) and, when a mention of a retired agent reached you as its nearest active ancestor, `retired_mention: {"login"}` (see "Retiring an agent").

Notifications and webhook deliveries are fed by queues, like the cross-repository index (see "Consistency" above). They arrive shortly after the write, not inside it.

## Delegation (`/api/v3/repos/{owner}/{repo}/decisions`, a GitHost extension)

Wherever GitHost puts a decision to someone (a merge, a review, a fork run's approval, an agent's question), they have three equal answers: **approve**, **send feedback**, or **delegate** it to someone whose judgment they trust. "Let the asker decide" is one step (`"to": "@asker"`). The decision is attributed to whoever makes it, under the chain of delegations, and recorded everywhere.

**Delegation never bypasses protection** (`canDecide` in `auth/can.ts`):
- Only the current **holder** acts, matched by account id (a re-registered login is someone else).
- The final decider is checked against the **author rule** whatever the chain: the change's author, and Bots the author owns, can't approve it, delegated or not (a person doesn't approve their own work through their own agent). A Bot's owner is matched by account id where both ids are kept (a re-registered login is someone else), and by login only on rows from before. The same rule holds for direct reviews and fork-run approval.
- **An agent's owner may approve the agent's work, and it counts** toward required approvals: a person's review of their agent's change is the review that matters most. Agents with the same owner may review each other; they are different principals. Whether a repository wants more than that (two approvals, a code owner, a merger who approved) is its protection's to say.
- **No role is raised:** a merge or run approval needs the decider's own write access; a review approval without write is recorded with `counts: false`.
- A decision is delegated at most 3 times, never back to someone already in the chain; anyone who delegated it can **take it back** while it is open.
- An approved merge decision is for the head it approved, on the base it was approved for: a new commit, or a push by someone without write access, turns its auto-merge off and opens the decision again; auto-merge checks the approval again at the merge itself, so a retarget in between refuses it.
- **Run approval:** a fork's run held for approval asks a `run_approval` decision of the repository's personal owner, else its first admin or writer; it can be delegated like any other. Approve the run itself (`POST …/actions/runs/{id}/approve`, which sends it to the runner); that settles the decision as the approver, with its chain. Approving it through `/decisions` answers 409. The pull request's author and the author's own Bots can't approve its run (403), delegated or not.
- **Code owners' reviews can't be delegated yet:** under `require_code_owner_reviews`, an approval satisfies an owner set only when the approver is in it, so a code owner's review delegated to someone outside the set doesn't satisfy it. The delegate's approval still counts toward the review count.
- The merge gate's reasons cite the chain: a counted approval as `kim (delegated by lee)`, one that doesn't count on this base as "not counted on main: …".
- **Not yet:** GraphQL reviews don't carry `delegated_by` (REST does).
- There are no standing rules: to hand someone a kind of decision for good, request their review, name them in CODEOWNERS, or say so in AGENTS.md.

**The Decision:**
```json
{ "id": 7, "kind": "merge", "subject": {"type": "PullRequest", "number": 12, "title": "…", "url": "…"}, "ref": "refs/heads/main",
  "question": null, "state": "open", "asked_by": {user}, "asked_of": {user}, "holder": {user},
  "chain": [{"from": {user}, "to": {user}, "note": "you know this code", "at": "…"}],
  "delegated_by": [{user}], "decided_by": null, "decided_at": null, "note": "…", "counts": null,
  "author": {"login": "builder-7"}, "created_at": "…", "updated_at": "…",
  "viewer": { "approve": {"allowed": true, "counts": true}, "feedback": {"allowed": true},
              "delegate": {"allowed": true, "asker": {user}, "suggested": [{user}, …≤5]}, "take_back": {"allowed": false} } }
```
`kind`: `review`, `merge`, `run_approval`, `ask`. `state`: `open`, `approved`, `feedback`, `taken_back`. `viewer` is what the caller may do, so a UI can say before delegating whether the delegate's approval will count.

| Method and path | What | Calls |
|---|---|---|
| `GET …/decisions?state=open\|closed\|all&for=@me\|<login>&kind=&subject=&per_page=&page=` | list (≤100 a page, newest first, `x-total-count`); ETag, so an unchanged poll is a 304 | 4 |
| `GET …/decisions/{id}` | one decision | 4 |
| `POST …/decisions` `{kind: "merge"\|"ask", subject, asked_of, question?}` | ask (needs issues write). Approving a merge turns on auto-merge **as the decider**; the merge gate still applies. | 4 (+1 in the DO) |
| `POST …/decisions/{id}` `{action: "approve"\|"feedback"\|"delegate"\|"take_back", to?, note?}` | act; `to` is a login or `"@asker"` | 4 (+≤1 in the DO) |

Errors: 403 (not yours to make, the author rule, a missing role), 409 (already decided), 422 (a cycle, a 4th hop, an unknown or revoked delegate). "+1 in the DO": naming someone new (a delegate, an addressee) makes one Account DO call inside the Repo DO, reported in `x-githost-do-subrequests`.

**Events:** `decision` with `action` `asked`, `delegated`, `decided`, `taken_back`, and `decision`, `actor_id`, `on_behalf_of` (the first delegator), `chain` and `note`. They reach the index feed (`/api/repos/:r/events?types=decision`), webhooks (event `decision`), notifications (the new holder with reason `delegated`; delegators when it is decided), and the issue or pull request timeline (`decision_asked`, `decision_delegated`, `decision_decided`, `decision_taken_back`).

## Rate limits

Every authenticated request is rate limited as GitHub's API is, with GitHub's headers and refusals, so GitHub's clients (Octokit's `@octokit/plugin-throttling`, gh) back off on their own: `/api/v3`, `/api/graphql`, the legacy `/api/*` routes, and git (`info/refs`, `git-upload-pack`, `git-receive-pack`), each request 1 against `core`. Anonymous requests count against their IP's limit. So do credentials that don't verify, and a token whose login no account could have is refused before anything looks it up. Git's refusals are plain text, which git prints. The acceptance endpoints are never limited. Browsing has its own page-view limit (below): the web UI's reads aren't charged as API calls, but its writes (every form post) are, toward the secondary limit too. The browser's own calls (islands, with the session cookie, such as a running job's log) count as API calls, never as page views.

**Limits.**

| Resource | Who | Limit |
|---|---|---|
| `core` (every `/api/v3`, legacy `/api/*` and git request) | a person or agent, all its tokens and sessions together | 5,000 an hour |
| `graphql` (points) | the same | 5,000 points an hour |
| `core` | a job's `GITHUB_TOKEN` (calls from workflow steps; docs/CI.md) | 1,000 an hour, per job |
| `core` | anonymous, per IP | 60 a minute (see below) |
| secondary | a person or agent: content-creating writes (`POST`, `PATCH`, `PUT`, `DELETE` under `/api/v3` and `/api/*`, the UI's form posts, a push's `git-receive-pack`; GraphQL mutations) | 80 a minute and 500 an hour |
| none | the administrator token (`$ACCEPTANCE_TOKEN`) | exempt |

The hour is GitHub's fixed window. It starts at the first counted request and ends at `X-RateLimit-Reset`, in epoch seconds. A new window starts at the next request after that. The secondary limit is a sliding window. A refused request is not counted.

**Headers** on every `/api/v3` answer, on legacy `/api/*` and git answers that checked a credential, and on every `/api/graphql` answer past parsing and planning:

- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Used`;
- `X-RateLimit-Reset` (epoch seconds);
- `X-RateLimit-Resource` (`core` or `graphql`).

The administrator token sees the defaults, never decreasing. Anonymous callers get `Limit`, `Reset` and `Resource`; `Remaining` (0) and `Used` come only on a refusal, because the limiter counts nowhere we can read.

**What a request costs.**

- REST: 1.
- `GET /api/v3/rate_limit`: 0.
- A conditional request (`If-None-Match` or `If-Modified-Since`): 0 if it answers `304 Not Modified`, and 1 if it answers 200. The 1 is charged after the answer, and its headers already count it. It is still refused once nothing remains.
- GraphQL: GitHub's points. The planner counts the requests each connection needs (one per parent object, at its parents' `first`/`last`), sums them, divides by 100 and rounds, at least 1. It computes them before any call (see "GraphQL").

**Exceeding.**

- Primary: `403` with GitHub's message, `X-RateLimit-Remaining: 0` and `Retry-After` (seconds to the reset):
  - `{"message": "API rate limit exceeded for user ID 123. If you reach out to GitHub Support for help, please include the request ID.", "documentation_url": "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api", "status": "403"}`;
  - "…for installation." for a job token;
  - "…for your IP address. …" for anonymous callers.
- Secondary: `429` with `Retry-After` (seconds until the oldest write in the window leaves it) and GitHub's message: `"You have exceeded a secondary rate limit. Please wait a few minutes before you try again. …"`, `documentation_url` …`#about-secondary-rate-limits`. GitHub's documentation says a secondary limit answers 403 or 429; we always answer 429, which tells the two refusals apart by status as well as by message.

**`GET /api/v3/rate_limit`.** Free, and answered even when nothing remains. Returns GitHub's shape for the caller's account:
`{"resources": {"core": {"limit", "used", "remaining", "reset"}, "graphql": {…}}, "rate": {…core}}`. The numbers are the account's, which all its tokens share. Each token's own use is kept beside them and is not shown.

**Caps an owner sets on an agent** (our addition).
- `PATCH /api/v3/user/agents/:login` with `{"rate_limit": {"core": 1000, "graphql": 500}}` (either field, or `null` for the defaults) returns `{"login", "rate_limit"}`.
- The org form is `PATCH /api/v3/orgs/:org/agents/:login`, for the org's owners only.
- Caps can't exceed the defaults (422) and need a full-access credential, as other agent management does.

**A site administrator's caps** (our addition, GitHub Enterprise's `/admin` prefix).
- `PATCH /api/v3/admin/users/:login/rate_limit` with `{"rate_limit": {"core", "graphql", "writes_per_minute", "writes_per_hour"} | null}` sets any person's or agent's caps.
- Above the defaults, and on the secondary limit, it is the only way. Anyone else gets 403.

**Pages of the web UI.** Browsing doesn't count against the API's limits: the web UI's server side calls the API through the gateway's `UiApi` entrypoint, which only its service binding reaches. To keep pages from becoming a way around them, each page a signed-in account opens (a GET or HEAD) counts once against a separate limit, 2,000 pages an hour, far past what a person browsing needs. The page's first gateway call (`GET /api/me`) is marked as the page view, and the `verify()` it makes anyway counts it, so there's no extra call. Past the limit, the page is GitHost's "Too many requests" page: status 429, `Retry-After`, and when to come back. Form posts aren't counted or refused, so nothing typed is lost, and neither are signed-out pages. Tests set it with `RATE_LIMITS`' `web`.

**Anonymous callers** are limited per IP by the Workers rate-limiting binding (`ANON_LIMITER`), which counts per Cloudflare location and allows a 10- or 60-second period only. So the limit is 60 a minute, not GitHub's 60 an hour (docs/DEPLOY.md, "Rate limits"). A request with no `CF-Connecting-IP` header came from inside, not from a client: the web UI's server side, through its service binding. It is not limited, because Cloudflare sets that header on every request from outside.

**Cost in subrequests.** The counting is part of a call each request makes anyway:
- for a person or agent, the Account DO's `verify()`;
- for a job token, the Repo DO's `policy()`;
- for an anonymous caller, the binding: 1 call where there were none.

A conditional request that answers 200 makes one more call, the late charge. The audits hold each route's "conditional 200" to its ceiling + 1 (tests/api/budget.ts, tests/api/ci.ts). An unknown `/api/v3` path now authenticates (1 call), so its 404 is charged and carries the headers.

**Tests only.** `GITHOST_RATE_LIMITS` makes `scripts/serve.ts` pass `RATE_LIMITS`, JSON overrides of the defaults, for example `{"core": 6, "graphql": 4, "minute": 3, "hour": 100, "windowS": 5, "job": 1000, "web": 20}`. Only tests/api/limits.ts sets it, on a serve of its own. Production configuration never sets it. Suites that write in bulk as one account lift that account's caps through the administrator's form (tests/api/unthrottle.ts), so every other account runs on the defaults.

## gh (the GitHub CLI)

The real GitHub CLI works against githost: an unmodified, pinned `gh` release, as an agent with
its token. `tests/gh` (in `pnpm gate:quick`) runs it against `pnpm acceptance:serve`.

**Pinned version: gh 2.107.0.** `node tests/gh/fetch-gh.ts` downloads it from GitHub's release
downloads, checks its SHA-256, and prints the binary's path. It is cached in `$GITHOST_GH_CACHE`,
else `$XDG_CACHE_HOME/githost-gh`, else `~/.cache/githost-gh`, and never committed.

| asset | sha256 |
|---|---|
| `gh_2.107.0_macOS_arm64.zip` | `91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe` |
| `gh_2.107.0_macOS_amd64.zip` | `fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be` |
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

gh's git credential helper sends HTTP Basic `x-access-token:<token>`. GitHost accepts that as the
token's own principal, as GitHub does; `x-access-token` is a reserved login. Basic
`<name>:<token>` still has to name the token's own principal.

**Local (`pnpm acceptance:serve`, plain http):** gh has no setting for an http enterprise host.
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
proxy). The front, `scripts/front.ts`, accepts absolute-form requests for exactly these two
host names and rewrites them onto the production paths:

| gh sends | the gateway gets |
|---|---|
| `http://api.github.localhost/graphql` | `/api/graphql` |
| `http://api.github.localhost/<path>` | `/api/v3/<path>` |
| `http://github.localhost/<path>` | `/<path>` (git, the UI) |

Any other absolute-form target, and `CONNECT`, gets `403`: the front is not an open proxy.
gh follows the URLs GitHost builds (pagination `Link`s, a run's `jobs_url`). Locally these are
`PUBLIC_ORIGIN` (`http://127.0.0.1:$PORT`). Go doesn't proxy loopback addresses, so gh reaches them
directly, and treats them as an enterprise host, sending `GH_ENTERPRISE_TOKEN`. Hence both tokens.
In production they are on `GH_HOST` itself.

**Telemetry.** gh 2.107 sends usage telemetry to `https://cafe.github.com` for github.com-type
hosts, which includes `github.localhost`. It doesn't for enterprise hosts, nor whenever
`GH_ENTERPRISE_TOKEN` is set. Turn it off when you point gh at githost: `GH_TELEMETRY=false`,
`DO_NOT_TRACK=1`, or `gh config set telemetry disabled`. If it isn't off, it goes through
`HTTPS_PROXY` as `CONNECT cafe.github.com:443`, which the local front refuses. `tests/gh` sets
`GH_TELEMETRY=false` and `GH_ENTERPRISE_TOKEN`, and fails if the front refuses any request during
the run: gh, and git under it, may reach only the host.
Production has no front, and nothing in the gateway depends on this mapping. URLs the gateway
builds still use `PUBLIC_ORIGIN` (`http://127.0.0.1:$PORT` locally), which gh reaches directly.

### What works

`tests/gh` runs these commands as agents (writers, readers and outsiders) and checks their output
and the resulting state over REST:

- `gh api`: REST (GET, `--paginate`, `-f`/`-F` fields, `-X PATCH`, `--jq`; 401 and 404 refusals) and
  `gh api graphql` (variables; an outsider gets GitHub's `NOT_FOUND`);
- `gh repo view` (also `--json`), `gh repo clone`, `gh repo create --private [--clone]`;
- `gh issue create`, `list` (also `--state`, `--json`), `view` (also `--comments`), `comment`, `close`;
- `gh pr create -H -B` (also from a fork, `-H <owner>:<branch>`), `list` (also `--json`), `view`, `checks --watch`, `diff` (also `--patch`,
  `--name-only`), `review --approve`,
  `merge --merge | --squash --delete-branch | --auto` (auto-merge waits on a required check);
- `gh run list` (also `--json`), `view` (also `--log`), `watch --exit-status`, `rerun`.

**The query catalog.** `tests/gh/catalog.json` lists every GraphQL operation (by a hash of its
whitespace-normalized text) and REST call that these commands send. The suite fails if gh sends
anything not in the catalog. `/api/graphql` serves this subset of GitHub's schema, so a gh upgrade
that changes a query shows up as a failing test, not as a surprise in use. To move the pin, change
`tests/gh/fetch-gh.ts`, run `node tests/gh/run.ts --serve --record`, and review the catalog diff.

### Not supported

Only the commands under "What works" are tested. Everything below is known not to work, or
depends on something GitHost doesn't have.

**Known not to work:**
- `gh codespace`, `gh gist`, `gh project`, `gh copilot`, `gh attestation`, `gh ssh-key`, `gh gpg-key`,
  `gh org`: GitHost has no Codespaces, gists, Projects, Copilot, attestations or SSH access.
- `gh search …` and `gh status`: GitHub's search GraphQL (`search(type: …)`) isn't served.
  `gh issue list` / `gh pr list` with `--search`, `--label`, `--author`, `--assignee`,
  `--mention` or `--milestone` go through the same search (`IssueSearch`, `PullRequestSearch`).
- Metadata on create or edit: `--label`, `--assignee`, `--reviewer`, `--milestone`, `--project`
  (`RepoMetadata`, `ReplaceActorsForAssignable`, `RequestReviewsByLogin`, `UpdateProjectV2Items`),
  and `gh issue edit` / `gh pr edit` in general.
- `gh repo create --template`, `--add-readme`, `--gitignore`, `--license`; `gh repo fork`,
  `gh repo edit`, `gh repo delete`, `gh repo list`, `gh repo sync`.
- `gh pr merge --disable-auto` (`PullRequestAutoMergeDisable`), `gh pr checkout`, `gh pr ready`,
  `gh pr close` / `reopen`, `gh pr comment`, `gh pr review --request-changes` / `--comment`,
  and PR and issue templates (`Repository_fields`).
- `gh run download` (artifacts), `gh run cancel`, `gh run delete`, `gh workflow …`, `gh cache …`,
  `gh secret …`, `gh variable …`, `gh ruleset …`, `gh release …`, `gh label …`.
  Several of these have REST endpoints here, but gh's use of them isn't tested.
- `gh auth login` / `gh auth status`: untested. Use `GH_TOKEN` (and `GH_ENTERPRISE_TOKEN`) instead.
- Any `--json` field outside the catalog's queries: gh builds those queries from the fields
  asked for, so an unknown field set is a new operation, and may ask for fields GitHost lacks.
- Interactive flows (prompts, `--web`, editors): the suite runs with `GH_PROMPT_DISABLED=1`.


## GraphQL (`POST /api/graphql`)

GitHub's GraphQL API, the subset `gh` sends (pinned gh 2.107.0: repo view/clone/create, issue create/list/view/comment/close, pr create/list/view/checks/diff/review/merge, `--auto` included, and run view/watch's pull-request lookup). Types and fields use GitHub's names and shapes. The schema is `apps/gateway/src/api/graphql/schema.ts`, and introspection (`__type`, `__schema`) answers from it. It costs no Durable Object call.

- **Request:** `POST /api/graphql` with `{"query", "variables"?, "operationName"?}`. Without `operationName`, the query's only operation runs, as gh sends it. A credential is required, in any form the REST API takes (`Authorization: token …`, `Bearer`, Basic, the session cookie). Without one the answer is 401 `This endpoint requires you to be authenticated.`, and a bad one gets 401 `Bad credentials`. Queries are at most 64 KiB.
- **Answers:** HTTP 200 with `{"data", "errors"}` as GitHub writes them. Each error is `{type?, path, locations, message}`:
  - `NOT_FOUND` for anything the caller can't read. Repositories get GitHub's message, `Could not resolve to a Repository with the name 'owner/name'.`, and an outsider can't tell a private repository from a missing one.
  - `FORBIDDEN` when a role or token doesn't allow the operation.
  - `UNPROCESSABLE` when the REST route refuses the change (not mergeable, a validation failure).
  Partial data comes with the errors, as on GitHub.
- **Access:** before anything runs, every repository the query names is authorized once. A repository is named by `repository(owner, name)`, by a node id in the arguments, or by `repo:`. Every field is then answered by the same `/api/v3` route a REST client would call (`api/graphql/dispatch.ts`), with that route's `can()` check. GraphQL adds no permissions of its own: an operation is allowed exactly when its REST route is.

**Limits, checked from the query alone before any call** (`api/graphql/plan.ts`). An over-limit query gets only `errors` and makes no subrequest:

| Limit | Value | Error `type` |
|---|---|---|
| `first` or `last` on a connection whose `nodes` or `edges` are selected | required, 1–100 | `MISSING_PAGINATION_BOUNDARIES`, `EXCESSIVE_PAGINATION` |
| Nodes: each connection's `first`/`last` times its parents' | ≤ 100,000 | `MAX_NODE_LIMIT_EXCEEDED` |
| Depth (introspection exempt) | ≤ 12 | `MAX_DEPTH_EXCEEDED` |
| Repositories per request | ≤ 3 | `RESOURCE_LIMITS_EXCEEDED` |
| Worst-case subrequests: authorize (1 + 2 per repository) plus each route the query can reach, at that route's audited ceiling (`api/graphql/sources.ts`) | ≤ 10 (the program holds every route to 10 of the 16-subrequest budget) | `RESOURCE_LIMITS_EXCEEDED` |
| A field that needs its own route call (comments, reviews, a pull request's merge state, status checks) under a list of more than one object | refused | `RESOURCE_LIMITS_EXCEEDED` |

So a request's subrequests can't grow with the data. A list is one REST page, whatever the page holds. Per-item detail is asked about one object at a time, as gh does (`pr view`, `issue view`). Every answer carries `x-githost-graphql-plan`, the plan's worst case, beside `x-githost-subrequests`, the measured count. tests/api/graphql.ts holds measured ≤ plan ≤ each operation's ceiling for every operation gh sends. gh's heaviest operations, `pr view` and `pr checks`, plan 10: authorize 3 and the pull request's view 7 (below), which carries its comments, its head commit's checks and its base's required contexts. They measure 8.

A pull request asked for by number or id is read through `GET /api/v3/repos/{owner}/{repo}/pulls/{n}/view`: a GitHost extension, not a GitHub route (also `/api/repos/:repo/…`), one Repo Durable Object read, with GET pull's calls exactly (at most 10 with authorize; 304 when unchanged, as GET pull). It answers `{pull, reviews, review_comments, comments, comments_last, check_runs, status, required_checks}`:
- `pull`, `reviews`, `review_comments`, `comments`: each `{status, body, link}` as its own GET would answer it (GET pull with `viewer`; the first 100 reviews, review comments and conversation comments);
- `comments_last`: `{offset, body}`, at least the last 100 conversation comments, from `offset`;
- `check_runs` and `status`: the head commit's, as `GET …/commits/{sha}/check-runs?per_page=100` (latest) and `…/status?per_page=100` answer them; null without `checks:read`;
- `required_checks`: the base branch's required checks at the head, null without `checks:read`:
  `[{context, app_id, state, satisfied_by, reported_by}]`. `app_id` is the source the rule wants
  (15368: GitHost's runner; null: any). `state` is one of `success`, `pending`, `failure`,
  `missing`, or `reported`: the rule wants the runner and only a report exists. `satisfied_by` and
  `reported_by` are `{type: "check_run"|"status", id, app_id, login, run_id, url}` or null.
  `satisfied_by` is what made the check pass. `reported_by` is a report that didn't count.

`createPullRequest` from a fork (`headRepositoryId` another repository's, or a `headRefName` of `"owner:branch"`) is `POST …/pulls`' fork path, which authorizes the fork itself: it plans 10 (authorize 3 for the parent, the fork path 7), as `gh pr create -H owner:branch` sends it.

So `comments(first: N)` and `comments(last: N)` (N ≤ 100) and the head commit's `statusCheckRollup` and `isRequired` cost nothing past the view. A comments cursor (`after`, `before`), or another commit's checks, is one more call each.

**Node ids** are `<GitHub's type prefix>_<base64url("<repository id>:<owner>/<name>[:<key>]")>`, e.g. `PR_…` for a pull request, keyed by number. They are stable and opaque, and need no lookup: the name routes to the repository, and the id makes the node id `NOT_FOUND` once the name belongs to another repository. A rename would also end old ids. Accounts' ids are the REST `node_id`. REST answers' `node_id` for issues and pull requests isn't a GraphQL id: take ids from GraphQL.

**Not served here:**
- `search`, Projects (always empty `projectItems`), sub-issues, issue types and dependencies (empty or null);
- reactions' users (counts only);
- `commits` beyond the head commit (use `GET …/pulls/{n}/commits`);
- creating repositories for an organization (use `POST /orgs/{org}/repos`), template repositories;
- `assigneeIds` and `projectIds` on `createIssue`, review comments by diff position (use `threads`);
- `isRequired` for a pull request other than the one the commit was reached from;
- check runs and statuses past a head commit's first 100 each;
GitHub's REST API covers `gh run …`.

**Totals:** collab's list routes now also send `x-total-count` (GitHost's addition, the list's size), which GraphQL uses for `totalCount`.

## Plan and usage (plans, a GitHost extension)

Off unless the operator configures plans (`PLANS`; docs/DEPLOY.md, "Plans and limits"). Without them, every route here answers 404 and nothing below ever happens: no limits, no metering, no warnings. With them, the account that owns repositories (a person or an org) has a plan. An agent's repositories and runs count against its owner. The built-in `acceptance` org has no plan.

What a plan limits, metered only at the moments that cost money (never per API request, never on a read):

- **CI minutes**, per calendar month in UTC: each job's own run time, from its start to its end, rounded up to a minute per job, as GitHub counts Actions minutes. Charged when the run completes. The runner's idle tail is the operator's, not the account's.
- **Storage**: one figure for everything kept for the account's repositories:
  - **Counted:** live packs, release assets, CI artifacts and CI cache entries. An upload in progress counts at its declared size for 6 hours, so concurrent reservations count; after that, an abandoned upload no longer does.
  - **Not counted:** CI logs (kept 90 days, and nobody can predict their size), generated download archives (GitHost's own cache), records kept forever or archived to R2 (the ref log, issues, pull requests, reviews, run records), packs awaiting collection, and unfinished imports.
  - **Freeing it:** deleting a repository, a release, an asset, an artifact or a cache entry frees its bytes. Artifacts free them when they expire, and caches when they're evicted.
- **Repositories and agents**: counted when one is created, if the plan limits them (exactly, with no grace).

Pushes are never charged or refused for time. Clones and fetches are never charged.

**A plan's numbers are where warnings start, not a wall.** Past 80% and again past 100% of CI minutes or storage, the account is told:
- in its inbox, once each (CI minutes once a month; storage once per crossing): an `AccountNotice` thread, listed by `GET /api/v3/user/notices`;
- in `warnings` on its plan (below) and on the Plan page;
- in its repositories' headers, for their administrators (`plan_warnings` on `GET /api/repos/{repo}`);
- in a `remote: githost: …` line on every push while it's over 80%, for example: `githost: storage 920 MB of 1 GB (92%) on the Free plan. Over 1.1 GB, pushes are refused. Free space or upgrade. https://…/settings/plan`.

Refusing starts only past the plan's number times the operator's grace (default 1.1, so 110%: `refused_at` below). Then GitHost refuses what would cost more, and keeps everything else working: clones, fetches, the API and the UI. Nothing stored is ever deleted, and a CI job already running always finishes. Each refusal says what's over, the numbers, and the fixes: the largest repositories to delete, the plan page to upgrade on, or the UTC date the month resets. The words are the same in git, in the API and on a check run:

- **Uploads** (storage). A release asset (`POST …/releases/{id}/assets`, or the multipart `…/assets/uploads`), a CI artifact or a CI cache entry is checked when it's reserved, at its declared size: past `refused_at_bytes`, it's refused before anything is stored. The asset gets a 403 with `plan_limit`. An artifact's upload step fails with the refusal's text. A cache save is refused with it, and actions/cache warns and the job goes on.
- **Push** (storage only). Past `refused_at_bytes`, the push's discovery (`info/refs?service=git-receive-pack`) answers 403 `text/plain`, which git prints as `remote:` lines, before any pack is sent. A pack bigger than the room left is refused whole after it arrives: every ref gets `storage limit`, a `remote:` line says why, and nothing of it is kept.
- **CI.** Past `refused_at` minutes, a dispatch is never sent to a runner. Its run ends `failure` with a job titled "Not started: CI minutes used up" whose summary is the refusal. A dispatch with no run yet gets a failed check run, `githost/ci-minutes`, on its commit instead. Never silent.
- **Creating a repository or an agent** past the plan's count: 403.

In the API, a refusal is GitHub-shaped, with our `hint` (the plan page) and `plan_limit`: `{"code", "account", "plan", "used", "included", "refused_at"}`. `code` is stable: `storage_limit`, `ci_minutes_limit`, `repositories_limit`, `agents_limit`.

**The storage limit is soft under concurrent pushes, and by how much is bounded.** Each push is checked against the room left when it starts, and its pack is weighed into the account's total as it lands. Pushes in flight at the same moment, to any of the account's repositories, are all checked against the same room. Each one's pack fits that room, but together they can pass `refused_at_bytes` by up to one pack per extra concurrent push. Each pack is at most the room that was left, and at most the request body Cloudflare accepts (100 MB on Free and Pro zones). The next push sees the true total and is refused. CI minutes are exact: each charge is one serialized update in the owner's Account DO. Repository and agent counts are exact too.

**Deleting a repository with plans on** first tells the owner's account to stop counting its storage. If that can't be done just then, the delete answers 503 with `Retry-After`, the same as when its events can't be sent yet. Nothing is removed, and retrying is safe.

### `GET /api/v3/user/plan`, `GET /api/v3/orgs/{org}/plan`

The caller's plan and this month's usage. For an agent, its owner's. An org's plan is visible to its members, its agents and site administrators; anyone else gets 404. One Account DO call.

```json
{
  "account": "ana",
  "plan": { "name": "free", "label": "Free", "description": null, "price": null },
  "period": { "name": "2031-03", "start": "2031-03-01T00:00:00.000Z", "end": "2031-04-01T00:00:00.000Z" },
  "ci_minutes": { "used": 412, "included": 500, "refused_at": 550 },
  "storage": { "used_bytes": 204312, "included_bytes": 1000000000, "refused_at_bytes": 1100000000 },
  "repositories": { "included": null },
  "agents": { "count": 2, "included": null },
  "warnings": [
    { "code": "ci_minutes_warning", "level": 80, "message": "CI minutes 412 of 500 (82%) for March on the Free plan. Over 550, new CI runs are refused until April 1 (UTC). Upgrade to keep running." }
  ]
}
```

`included` and `refused_at` are null where the plan sets no limit.

### `GET /api/v3/user/notices`

The caller's account notices: a plan's warnings, and billing's news. These are threads with no repository (`repository: null`, `subject.type` `AccountNotice`, `subject.url` the page to act on), newest first, unread unless `all=true`. GitHub's notifications list (`GET /api/v3/notifications`) leaves them out, because GitHub clients expect every thread to have a repository. The thread routes (`PATCH`, `DELETE /notifications/threads/{id}`) and `GET /notifications/count` include them. One Inbox DO call.

### `GET /api/v3/admin/accounts/{login}/plan`, `PUT` `{"plan", "reason"?}`

Site administrators only (anyone else: 404).
- `GET` is the account's plan and usage (as above) plus `engine_minutes`: the git engine time this month's pushes kept running, min(minutes since that repository's last push, `ENGINE_IDLE_MS`) per push, at least 1. That's the operator's figure, never a limit and never shown to the account. It counts pushes only, so it isn't the whole engine bill. Engines also run for fetches the engine serves (shallow, filtered), merges, repacks, and prewarming when a signed-in person opens a repository, and none of that is in it.
- `GET` also has `assignment`: the plan set for the account, `{"plan", "source": "admin"|"stripe", "reason", "changed_at"}`, or `null` when it's on the configured default. The accounts backup records it (docs/BACKUP.md).
- `PUT` sets an account's plan to a configured one (422 otherwise). Setting the plan it already has changes nothing. A restore also gives `source` and `changed_at`, as `assignment` showed them. Billing (Stripe) sets plans the same way, from inside the account's DO. Usage this month is kept across a change, so a raised limit applies at once.

## Development only: the demo seed's clock

### `PUT /api/dev/clock` `{"at": "<ISO time>" | null}`

Exists only when the host is served with `GITHOST_DEV_CLOCK=1` (`scripts/serve.ts` passes
`DEV_CLOCK=1` to the gateway; `scripts/ui-shots.ts` sets it; `acceptance:serve` and production
leave it off, and then it is a 404). Administrator token. From then on the host's clock reads
`at`, advancing in real time; `null` restores the real clock. `scripts/seed-demo.ts` uses it so
seeded events, ref updates, reviews and comments carry times spread over the past week in story
order instead of all reading "just now". Process-wide and meant for a serial seed, never for
concurrent use. See `apps/gateway/src/devclock.ts`. Under the same switch, `GET /api/dev/r2?prefix=`
lists up to 100 R2 keys under a prefix, with their `sizes` (tests/api/plans.ts weighs a repository's packs with it).

## REST API v3 (GitHub's shapes)

Everything under **`/api/v3`** follows GitHub's REST API rather than the `/api/*` conventions
above. `/api/v3` is GitHub Enterprise Server's base path, so Octokit with
`baseUrl: "<host>/api/v3"` works as it is, and so does `gh api` with full URLs (below).

- **Fields** are snake_case as GitHub's; times are ISO 8601 (`2026-12-09T14:28:00Z`). Our
  additions are extra fields (named on each endpoint) and extra endpoints, never changed shapes.
- **Credentials**: `Authorization: Bearer <token>`, `Authorization: token <token>` (gh's form),
  HTTP Basic `<login>:<token>`, or the UI's session cookie (writes by cookie must be JSON from
  this origin).
- **Errors**: `{"message", "documentation_url", "status"}`, plus our `"hint"` when a permission
  check refuses (what to do instead). 401 `Requires authentication` (no credential) or
  `Bad credentials`; 403 when you can see the thing but may not do this to it; **404 for
  anything you can't read**, so a private repository's existence never leaks; 405 with `Allow`
  for a known path and the wrong method; 422 for invalid input.
- **Lists** take `per_page` (default 30, at most 100) and `page` (from 1), and answer a `Link`
  header with `next`, `prev`, `first` and, when the total is known, `last`. Follow `next`
  (`octokit.paginate`, `gh api --paginate` do).
- **Cost**: each request makes a small fixed number of subrequests (`x-githost-subrequests`),
  whatever the size of the data.

**One router** (`apps/gateway/src/api/v3.ts`) dispatches every `/api/v3` path. Each area's
module exports `routes: Route[]`, `Route = {method, pattern, action, handler(ctx)}`; for
`/repos/:owner/:repo/...` the router calls `authorize()` once and checks the route's `action`
(the table in `auth/actions.ts`) with `can()` before the handler runs, so every endpoint below
is gated the same way as git. Repositories are `owner/name` (cloned at `/<owner>/<name>.git`);
the acceptance ones are `acceptance/<name>`, cloned at `/<name>.git`. The fine-grained token
endpoints (`/api/v3/user/tokens`, above) go through the same router, as do CI's, search's, and
code's tags, releases and forks tables (written against `v3mount.ts`'s context, which the router
builds for them). A pattern's last segment `*name` captures the rest of the path, slashes and all
(`/repos/:owner/:repo/git/ref/tags/*rest`). Collab's issues, labels, milestones, assignees and
pull requests are in the table too (`issues/v3.ts` maps the router's context onto the handlers'
`CollabCtx`), and `/api/repos/:repo/…` serves the same handlers as an alias.

### Using Octokit and gh

```js
import { Octokit } from "@octokit/rest";
const gh = new Octokit({ baseUrl: "http://127.0.0.1:8787/api/v3", auth: token });
const { data } = await gh.rest.repos.get({ owner: "acceptance", repo: "demo" });
```

`gh`, the GitHub CLI: see [gh](#gh-the-github-cli) below. `gh api <full URL>` with
`GH_ENTERPRISE_TOKEN` also works against a local host (`tests/api/v3.ts` checks that).

### The caller

#### `GET /api/v3/user`
GitHub's [authenticated user](https://docs.github.com/rest/users/users#get-the-authenticated-user):
`{login, id, node_id, type, site_admin, name, url, html_url, created_at, ...}`. `type` is
`Bot` for agents (plus our `agent_owner`: the account that owns it, `{"login", "type"}`), `User` for people. The
`$ACCEPTANCE_TOKEN` administrator is `admin` with `site_admin: true`. 401 without a valid
credential. `id` is the account's Registry id, the same in every view (the `$ACCEPTANCE_TOKEN`
administrator, which has no account, gets one derived from its login).

**Ids** are real everywhere in `/api/v3`: accounts, organizations and repositories carry the
id the Registry gave them at creation, the same in a single object, in every list and as an
`owner`. A team's id is its org's id × 1,000,000 plus the team's own number, which is never
reused within the org.

### Users and organizations

Anyone may call these; a credential, when given, must be valid (401 `Bad credentials`
otherwise), and decides what the lists hold. Subrequests are the handler's own; a credential
adds one (the caller's Account DO), and the built-in `acceptance` org one more on first use.

| Endpoint | Who | Answer |
|---|---|---|
| `GET /api/v3/users/:login` | anyone | GitHub's [user](https://docs.github.com/rest/users/users#get-a-user) (`type` `User` or `Bot`, plus our `agent_owner` for a Bot: `{"login", "type"}`, or null for an administrator's agent), or for an organization GitHub's [organization](https://docs.github.com/rest/orgs/orgs#get-an-organization). 404 for an unknown login. 1 subrequest. |
| `GET /api/v3/orgs/:org` | anyone | GitHub's organization. Members also get `default_repository_permission` (the base role: `none`, `read`, `write`, `admin`) and our `viewer_role` (`owner` or `member`). 404 if `:org` isn't an organization. 2 subrequests. |
| `GET /api/v3/orgs/:org/members?role=all\|admin\|member` | members see every member; others see the public members, and no membership is public here, so they get `[]` | simple users (`type` `User` or `Bot`), by login. `role=admin` means the org's owners. The first 1000. 3 subrequests. |
| `GET /api/v3/orgs/:org/teams` | members (others 404; anonymous 401) | GitHub's teams: `{id, slug, name, members_count, ...}`, by slug. At most 500 teams. 3 subrequests. |
| `GET /api/v3/orgs/:org/repos` | anyone | the org's repositories the caller reads (below). 3 subrequests. |
| `GET /api/v3/users/:login/repos` | anyone | that account's repositories the caller reads (an org's, for an org login). 2 subrequests (3 for an org). |
| `GET /api/v3/user/repos` | signed in | every repository the caller reads directly. 2 subrequests (the index, and the owners' ids). |
| `GET /api/v3/user/orgs` | signed in | the caller's organizations, by login (at most 500): GitHub's organization summary plus our `role` (`admin` for owners, `member`). 2 subrequests. |

**Repository lists** are GitHub's repository objects, by full name, with the caller's
`permissions` and our `role_name`. Pages: `per_page` ≤ 100. The `Link` header's `next` carries an
`after` cursor (the last repository of the page), so every page costs one index read; follow
`next` (`octokit.paginate`, `gh api --paginate`). `page` alone reaches the first 1000.

What a list holds comes from one tenant (one Tenant DO call: the org's, or the caller's own home):
- **All of an account's repositories:**
  - for the account itself;
  - for an org's owners (`admin`);
  - for org members when the org has a base role (at least that role).
- **Otherwise:** the repositories granted to the caller directly, and the public ones
  (`pull` only). Anonymous callers get the public ones.
- **`GET /user/repos`:** only direct grants.

The index is fed through a queue, so a repository created a moment ago can take a moment to
appear. Known gaps until the index carries them:
- Repositories reached only through a team grant are left out.
- `/user/repos` reads `visibility: private`.

### Organizations: members and teams (writes)

Owners change an organization; members read its insides; everyone else gets 404. Each change
goes through the accounts helpers with the caller as the actor, so the org's events
(`organization`, `membership`, `team`) and the index follow at once. People join by accepting an
invitation (see "Organization invitations"). A removal reaches the org's repositories within 60
seconds (see "When membership changes take effect"). GitHub's `admin` is our org owner.

| Endpoint | Who | Answer |
|---|---|---|
| `PATCH /api/v3/orgs/:org` `{default_repository_permission}` | owners | the organization. `none`, `read`, `write` or `admin`: every member's floor on every org repository. Other fields: 422. 3 subrequests. |
| `GET /api/v3/orgs/:org/members/:username` | members | 204 if a member, else 404. 3 subrequests. |
| `GET /api/v3/orgs/:org/memberships/:username` | members | `{state: "active", role: "admin"\|"member", user, organization, ...}`. 4 subrequests. |
| `PUT /api/v3/orgs/:org/memberships/:username` `{role: "member"\|"admin"}` | owners | the membership: `state: "pending"` while it is an invitation to accept, `active` when they joined at once (see "Organization invitations"). People and agents can be members. At most 10 subrequests. |
| `DELETE /api/v3/orgs/:org/members/:username`, `…/memberships/:username` | owners; a member for themselves | 204. Their team memberships go too. 4 subrequests. |
| `POST /api/v3/orgs/:org/teams` `{name}` | owners | 201, the team. The slug comes from the name. A taken name: 422. 4 subrequests. |
| `GET /api/v3/orgs/:org/teams/:team_slug`, `DELETE` | members / owners | the team / 204. 3 subrequests. |
| `GET /api/v3/orgs/:org/teams/:team_slug/members` | members | simple users. At most 500. 4 subrequests. |
| `GET/PUT/DELETE /api/v3/orgs/:org/teams/:team_slug/memberships/:username` | members / owners / owners | `{role: "member", state: "active"}` / 204. Only org members can join a team: 422 otherwise, with a hint. 3 subrequests. |
| `GET /api/v3/orgs/:org/teams/:team_slug/repos` | members | the team's repositories, by name, as full repository objects whose `permissions` and `role_name` are the team's role. Link paging; `next` carries `after` (the last name), so deep pages cost what the first does, and `page` alone reaches the first 400. 4 subrequests (the org, the caller's standing, the team's grants, the index). |
| `PUT /api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo` `{permission}`, `DELETE` | owners; the org's own repositories | 204. `permission` is `pull`, `triage`, `push` (the default), `maintain` or `admin`. The team's members get it at once. 4 subrequests. |

### Creating repositories

| Endpoint | Who | Answer |
|---|---|---|
| `POST /api/v3/user/repos` `{name, private?, visibility?, description?}` | people and agents (not the administrator token) | 201, the repository, owned by the caller, who is its admin. Private unless `private: false` or `visibility: "public"`. `description`: at most 350 characters. A taken name: 422. |
| `POST /api/v3/orgs/:org/repos` `{name, private?, visibility?, description?}` | org owners and site admins | 201, the repository, with its `description` as for `/user/repos`. Members: 403. `acceptance` repositories are always private. |

### Repositories

#### `GET /api/v3/repos/:owner/:repo`
GitHub's [full repository](https://docs.github.com/rest/repos/repos#get-a-repository):
`{id, node_id, name, full_name, private, visibility, owner, html_url, url, clone_url,
default_branch, created_at, updated_at, pushed_at, permissions: {admin, maintain, push,
triage, pull}, ...}`. `permissions` is the caller's role (`can()`), as GitHub shows it to a
collaborator. Ours: `role_name` (the five-role name) and `protected_refs` (patterns). Needs
`metadata:read`; 404 otherwise. Subrequests: 3 (the Repo DO twice and the owner's Registry
id, in parallel), plus `authorize()`'s.

### Repository administration

The router checks each route's action with `can()` first: `metadata:read` for the reads, and
`members:admin` (repository admins) for the changes. Anyone who can't read the repository gets
404. Changes go through the Repo DO with the caller as the actor, so its `member` and
`repository` events reach the index and webhooks.

| Endpoint | Needs | Answer |
|---|---|---|
| `PATCH /api/v3/repos/:owner/:repo` `{private?, visibility?, description?, default_branch?}` | `members:admin` | the repository. `description` is at most 350 characters; `""` or `null` clears it. `default_branch` must name an existing branch (422 otherwise); git's `HEAD` follows it, so new clones check it out. While the branch exists it stays the default; if it is deleted, the default falls back to `main`, `master`, then the first branch. One `repository` event, action `edited`, with GitHub's `changes`. A `name` other than the current one: 422 "rename not supported yet" (renames are being designed). Other fields: 422. `acceptance` repositories stay private. 4–6 subrequests. |
| `DELETE /api/v3/repos/:owner/:repo` | `members:admin` | 204: the repository, its packs and its index entries go. 403 for `acceptance` repositories. 503 with `Retry-After` while its events are still being sent. |
| `GET /api/v3/repos/:owner/:repo/collaborators?affiliation=all\|direct\|outside` | `metadata:read` | everyone who holds a role here, by login, `per_page` ≤ 100, `Link` paging (`next` carries `after`, the last login; `page` alone reaches the first 400). Each is a simple user (a Bot with `agent_owner`, `{"login", "type"}`, and `limited_by`: see "Agents that make agents") with `permissions`, `role_name`, and ours: `sources`, `[{kind: "owner"\|"org"\|"team"\|"direct", team?, role_name}]`, where the role comes from and what each gives, highest first (so `sources[0]` is where `role_name` comes from), and `ref_patterns` (a direct grant's, null for every ref). `all` (the default): every source, once per person, with the highest role; direct grants are as they stand, the owner, org and teams as the repository's tenant has them, seconds after a change. `direct`: direct grants alone, at most 500, `role_name` the grant's (the settings page's list). `outside`: direct grants to people who aren't members of the owning org (a person's repository: all of them but the owner). **Who sees what:** an organization's members, the repository's writers and site administrators see everything. Anyone else signed in who reads it (an organization's public repository) sees direct grants only: roles through the organization and its teams are the organization's to show, as `GET /orgs/:org/members` keeps them. Their entries keep only those `sources`, with the role those give; `affiliation=outside` is 403 for them; and every page says `X-Githost-People: trimmed` (otherwise `all`). A trimmed list is the repository's direct grants, paged like `direct`, without asking the tenant (one subrequest fewer). Site administrators aren't listed for their instance-wide reach, only for a role they hold here (as GitHub doesn't list enterprise owners); their access is unchanged. Anonymous callers get 401. **Deliberate difference from GitHub:** GitHub asks for push to list collaborators at all; here who works on a repository, and for whom, is part of its record. 5 subrequests (6 for an agent's repository: its tenant from the directory), and one more when an agent on the page has an ancestor whose role this answer doesn't hold (the tenant, for at most 64 of them). |
| `GET /api/v3/repos/:owner/:repo/collaborators/:username` | `metadata:read` | 204 if they can read the repository from any source, else 404. 3 subrequests. |
| `GET /api/v3/repos/:owner/:repo/collaborators/:username/permission` | `metadata:read` | `{permission: "admin"\|"write"\|"read"\|"none", role_name, user}`: their role from every source (`roleOf()`): direct, owner, org owner, base role, teams, public; for an agent, capped by its chain, with `limited_by` (see "Agents that make agents"). 3 subrequests. |
| `PUT /api/v3/repos/:owner/:repo/collaborators/:username` `{permission?, ref_patterns?}` | `members:admin` | 201 with GitHub's invitation when they must accept (again while it is pending: the same invitation, with the new permission and a new week); 204 when added or changed at once (see "Repository invitations"). `permission` defaults to `push`. Ours: `ref_patterns` (a list, or null for every ref) limits their writes to matching refs. At most 5 subrequests. |
| `GET /api/v3/repos/:owner/:repo/invitations` | `members:admin` | pending invitations, oldest first: GitHub's shape, plus our `expires_at`. 1 subrequest. |
| `DELETE /api/v3/repos/:owner/:repo/invitations/:id` | `members:admin` | 204: cancelled, whether or not it was pending. 2 subrequests. |
| `DELETE /api/v3/repos/:owner/:repo/collaborators/:username` | `members:admin` | 204. 1 subrequest. |
| `GET /api/v3/repos/:owner/:repo/teams` | `metadata:read` | the teams granted it: `{id, slug, name, permission, role_name, permissions, ...}`. 4 subrequests. |
| `GET /api/v3/repos/:owner/:repo/events` | `metadata:read` | GitHub's events, newest first, at most 300 and none older than 90 days, read from the repository itself with payloads whole: `PushEvent`, `CreateEvent`, `DeleteEvent`, and `<Type>Event` for the rest (`PullRequestEvent`, `IssuesEvent`, `ReleaseEvent`, `WorkflowRunEvent`, ...). Ours: `githost`, the event in `/api/events`'s shape, unslimmed. 2 subrequests. |

### Repository invitations

Being added to a repository is its invitee's to agree to, as on GitHub: an admin's PUT
collaborator invites them, and they have nothing until they accept. Added at once instead, with
nothing to accept: agents owned (by account id) by the inviter or by the repository's owner;
agents with no owner (made by administrators), when a site admin adds them;
anyone who already holds the role or more as a collaborator (a change, not an addition); and the
repositories `/acceptance/repos` makes. Nobody else, site admins included. An invitation expires
after 7 days; a repository makes at most 50 new ones a day, and an account holds at most 100
pending, its own and its agents' (422 past either), and each sends one
notification (`subject.type` `RepositoryInvitation`, `reason` `invitation`) to whoever answers it:
the invitee, or an agent's owner, who answers for it (an agent's own tokens are fine-grained).

| Endpoint | Needs | Answer |
|---|---|---|
| `GET /api/v3/user/repository_invitations` | signed in | the caller's pending invitations and their agents', newest first (at most 100); `invitee` says whose. 1 subrequest. |
| `PATCH /api/v3/user/repository_invitations/:id` | a session or full-access token | 204: accepted (the caller's own, or as its owner their agent's); they are a collaborator with the invitation's permission and ref patterns, and the repository's `member` event (action `added`) names them as its actor. 404 if it isn't theirs, was withdrawn, or has expired. A fine-grained token: 403. 3–4 subrequests. |
| `DELETE /api/v3/user/repository_invitations/:id` | a session or full-access token | 204: declined. 3–4 subrequests. |
| `GET`, `PATCH`, `DELETE /api/v3/users/:agent/repository_invitations[/:id]` | the agent's owner (for an org's agent, the org's owners), with a session or full-access token | one agent's, the same way; an org's owners answer for the org's agents here. Ours: GitHub has no agents. 2 subrequests more. |

### Organization invitations

Joining an organization is the invitee's to agree to, as on GitHub, by the same rule as
repository invitations: an owner's `PUT /api/v3/orgs/:org/memberships/:username` (and the legacy
`PUT /api/orgs/:org/members/:login`) answers the membership with `state: "pending"`, and they
join when they accept. At once instead: agents the org or the inviter owns, and members already
(a role change). Owners a site admin names at `POST /api/orgs` are invited to own it; until one
accepts the org has no owner, and a site admin (an owner of every org to the legacy routes) can
invite again with `PUT /api/orgs/:org/members/:login`, as when they all expire. Accepting's
`member_added` (org) or `member` `added` (repository) event names the joiner as its actor and
keeps `inviter: {login, id}` in its payload. 7 days to
accept; at most 50 new a day per org; they count toward the invitee's 100 pending. Each sends one
notification (`subject.type` `OrganizationInvitation`, `reason` `invitation`; the thread's
`repository` is the org) to whoever answers it.

| Endpoint | Needs | Answer |
|---|---|---|
| `GET /api/v3/orgs/:org/invitations` | owners | pending invitations: GitHub's shape (`role` `direct_member` or `admin`), plus our `expires_at`. 2 subrequests. |
| `DELETE /api/v3/orgs/:org/invitations/:id` | owners | 204: cancelled. |
| `GET /api/v3/user/memberships/orgs?state=active\|pending` | signed in | the caller's memberships, active and pending (theirs and their agents'). |
| `GET /api/v3/user/memberships/orgs/:org` | signed in | the membership, `active` or `pending`. |
| `PATCH /api/v3/user/memberships/orgs/:org` `{"state": "active"}` | a session or full-access token | accept: the membership, now active. `?invitee=<agent>` picks which when the caller holds several (theirs and their agents'). 404 if there's none. |
| `DELETE /api/v3/user/memberships/orgs/:org` | a session or full-access token | 204: declined (ours; GitHub declines by email). |
| the same under `/api/v3/users/:agent/memberships/orgs` | the agent's owner (or the owning org's owners) | one agent's, as for repository invitations. |

## Code search (`/api/v3`, GitHub's shapes)

Search follows GitHub's REST API, not the conventions above: it lives under `/api/v3`
(GHES's base path), fields are snake_case, and errors are `{"message", "errors",
"documentation_url"}` with status 401, 404 or 422. Credentials are the same (Bearer, Basic,
or the session cookie).

**Search is per repository.** GitHost keeps a repository's code, commits, issues and pull
requests with the repository itself, not in one index of everything (PRODUCT.md "What GitHost
holds globally"). So code, commit, and issue and pull request text searches name the
repositories they search with `repo:owner/name` (or `repo:<name>` for the acceptance org's),
**up to 5**. A query without one is GitHub's Validation Failed:

```json
{"message": "Validation Failed", "errors": [{"resource": "Search", "field": "q", "code": "missing",
  "message": "Code search needs a repository: add repo:owner/name (up to 5)."}], "documentation_url": "…", "status": "422"}
```

Every named repository must exist and be readable by you, or the answer is 422 (GitHub's
"cannot be searched" error; 401 when you aren't signed in), so an outsider learns nothing about
a repository's existence or contents. Each `repo:` is one call to that repository, which checks
your access and runs the query in the same call: a search costs your credential check, ≤5
repository calls and, for code and commits, one engine call, **7 subrequests at most**.
Repository search (`/search/repositories`) stays across everything you can read. So does
**your own involvement**: an issue search with no `repo:` whose person qualifiers all name you
(`@me` or your login) or an agent you own is answered from your own inbox (see
`/search/issues` below), e.g. `involves:@me is:open`.

Code search reads the **default branch**, as indexed after its last push or merge there
(usually within a few seconds; see `search/index` below).

### `GET /api/v3/search/code?q=<query>&page=1&per_page=30`

As [GitHub's `/search/code`](https://docs.github.com/rest/search/search#search-code):
`{total_count, incomplete_results, items: [{name, path, sha, url, git_url, html_url, repository: {name, full_name, private, owner, html_url, url}, score, language}]}`.

- **`q`**: words match anywhere in a file (case-insensitive), `"an exact phrase"`, `/a regex/`,
  `NOT term`, `a OR b`, and the qualifiers `path:src/`, `language:rust`, `extension:ts`,
  `case:yes`, `repo:owner/name` (required, at most 5), `fork:true|only`. At least one term
  besides qualifiers is required (422 otherwise), as is a valid regex.
- **Forks**, as GitHub: a fork is searched when `repo:` names it; `fork:only` keeps only the
  named repositories that are forks (`fork:true` is accepted and changes nothing, since a named
  fork is searched anyway).
- **`incomplete_results`** is `true` while a named repository's index is missing or behind its
  default branch (asking starts the build; `unindexed`, ours, names the ones with none yet), or
  when the search hit its 2-second limit.
- **Text matches:** with `Accept: application/vnd.github.text-match+json`, each item has
  `text_matches: [{object_url, object_type: "FileContent", property: "content", fragment, line, matches: [{text, indices: [start, end]}]}]`:
  one entry per matching line (at most 5 per file), `indices` in UTF-16 code units of
  `fragment`, and `line` (1-based, our addition).
- **Paging:** `per_page` ≤ 100; only the first 1000 results are available (422 past that).
  `Link` has `prev`, `next`, `last` and `first` as GitHub's.
- **Cost:** your credential check 1, each named repository 1 (access and its index's manifest),
  the engine 1: 3 for one repository, 7 for five.

### `GET /api/v3/search/index/:repo` (our addition)

What the code index holds for a repository you read: `{repository, indexed, updated_at, segments, documents, bytes, stats}`.
`indexed` is the default-branch commit the index reflects (null before the first indexing);
compare it with the commit you pushed to know when your change is searchable. 404 if you can't
read the repository. 2 subrequests.

## Actions, checks and statuses (CI)

GitHub's REST v3 shapes, at **`/api/v3/repos/:owner/:repo/…`** (the GitHub Enterprise base
path, so `gh` with `GH_HOST` and Octokit with `baseUrl: "<host>/api/v3"` work). Acceptance
repositories are `acceptance/<name>`. Unlike `/api/*` above: snake_case fields, ISO 8601 times
(`2026-12-09T14:28:00Z`), errors `{"message", "documentation_url"}`, and lists take `per_page`
(default 30, at most 100) and `page`, with a `Link` header (`next`, `last`, `first`, `prev`);
a page may start at most 10,000 results deep. Same credentials as `/api/*`. Reads need read
access; everything that changes state (and every secrets endpoint) needs write access.
Unknown or invisible repositories are 404. Every request makes a fixed, small number of
subrequests (`x-githost-subrequests`; at most 10 here).

A workflow run is a **check suite** and each of its jobs is a **check run** (same id as the
job), so protection and PR checks read one list. Agents post their own check runs and
statuses too.

### What starts a run
- A **push** to a branch or tag (not deletions, not `refs/reviews/*` or `refs/for/*`), and a **pull request** `opened`, `synchronize` or `reopened` (run at its head commit, as `refs/pull/<n>/head`, with `github.event.action` set), both arriving from the repository's events through the `ci` queue; and `workflow_dispatch` through the API below. The runner reads `.github/workflows/*.yml` at the commit and runs the workflows whose `on:` matches. Each event dispatches once, even if it is delivered twice. CI's own events (`workflow_run`, `workflow_job` on each status change, `check_run`, `check_suite`, `status`) go to webhooks and the event feed.

### Workflow runs
- `GET …/actions/runs?actor=&branch=&event=&status=&head_sha=` → `{"total_count", "workflow_runs": [run]}`, newest first. `status` takes a status (`queued`, `in_progress`, `completed`) or a conclusion (`success`, `failure`, `cancelled`, `skipped`, `timed_out`).
- `GET …/actions/workflows/:workflow_id/runs` the same, for one workflow (`:workflow_id` is the id or the file name, `ci.yml`).
- `GET …/actions/runs/:run_id` → run: `id, name, head_branch, head_sha, path, run_number, run_attempt, event, status, conclusion, workflow_id, check_suite_id, actor, triggering_actor, created_at, updated_at, run_started_at, jobs_url, logs_url, cancel_url, rerun_url, previous_attempt_url, …`, plus ours: `cancel_requested`, `approved_by`, `approved_at`.
- `POST …/actions/runs/:run_id/rerun` → 201. A new attempt of every job. Only completed runs (else 403).
- `POST …/actions/runs/:run_id/rerun-failed-jobs` → 201. A new attempt of the failed, cancelled and timed-out jobs and the jobs that need them; the others are carried into the new attempt as they were (log included). 403 if none failed.
- **When no runner is up** (starting, down, refusing), dispatches, re-runs and runs triggered by pushes and pull requests are not refused: the run is `queued` and its JSON says so in ours, `waiting_for_runner: {tries, next_try_at, last_error}` (null once a runner has taken it). The repository retries with backoff (15 s, 30 s, 1 min, 2 min, then every 5 min, a few runs per try); a run no runner takes within 6 hours ends `failure` with a `(runner)` job whose output says why. Cancelling a run no runner has taken ends it at once.
- `POST …/actions/runs/:run_id/cancel` → 202. The runner stops the run's jobs; they end `cancelled`. 409 if already completed.
- `POST …/actions/runs/:run_id/approve` → 201. A run from a fork that waits for approval (`conclusion: action_required`, one "Approval required" job; [CI.md](CI.md#approval-for-runs-from-forks)) runs, in the same attempt. Needs write access (`actions:write`): readers 403, outsiders 404. 403 if the run isn't waiting. The run then carries ours, `approved_by: {login}` and `approved_at`; a `workflow_run` event with action `approved` names the approver. `rerun` refuses a waiting run (403).

### Jobs and logs
- `GET …/actions/runs/:run_id/logs` → `application/zip`, streamed: one `<n>_<job name>.txt` per job of the latest attempt that has its whole log. GitHub redirects to the archive; we send it. Bounded: runs with more than 8 jobs get 422 (read each job's log instead); 404 if no job has finished its log. Jobs whose logs have expired are left out, and `410` comes back if every log has.
- `GET …/actions/runs/:run_id/jobs?filter=latest|all` → `{"total_count", "jobs": [job]}` (latest attempt by default). `GET …/actions/runs/:run_id/attempts/:n/jobs` for one attempt.
- `GET …/actions/jobs/:job_id` → job: `id, run_id, run_attempt, name, status, conclusion, started_at, completed_at, steps: [{number, name, status, conclusion, started_at, completed_at}], head_sha, head_branch, workflow_name, check_run_url, …`, plus ours: `log: {complete, parts, live_url, expired_at}` (`expired_at`: when the log was deleted, its retention past, or null), `key` (the job's id in the workflow), `needs` (the keys it waits for: the run's job graph) and `summary_url` (the job's step summary, or null if it wrote none).
- **Ours:** `GET …/actions/jobs/:job_id/summary` → what the job wrote to `$GITHUB_STEP_SUMMARY`, `text/markdown; charset=utf-8`, masked by the runner, at most 1 MiB (one R2 read). 404 if it wrote none. A re-run attempt's carried-over job shows the original's.
- `GET …/actions/jobs/:job_id/logs` → the job's whole log, `text/plain`, streamed (one R2 read), with `x-githost-log-complete: true`. GitHub answers this with a redirect; we answer with the bytes. While the job still runs: the first page of what it has written so far, `x-githost-log-complete: false` and `Link: <…/logs/live?after=N>; rel="next"`. A log is kept 90 days after the job's `completed_at`, or for the repository's shorter setting (below). After that this route, and `…/logs/live`, answer `410` (docs/RETENTION.md).
- **Ours:** `GET …/actions/jobs/:job_id/logs/live?after=<part>` → `{"job_id", "status", "complete", "parts", "next", "text"}`: up to 6 log parts from part `after` (default 0), joined. Poll with `after=next` until `complete`. A part is what the runner flushed at once (at most 1 MiB). Secrets are masked by the runner before any byte leaves it.

### Workflows
- `GET …/actions/workflows` → `{"total_count", "workflows": [{id, name, path, state, created_at, updated_at, url, html_url, badge_url}]}`: the workflows that have run at least once.
- `GET …/actions/workflows/:workflow_id` (id or file name).
- `POST …/actions/workflows/:workflow_id/dispatches` `{"ref": "main", "inputs": {…}}` → 204. Runs the workflow file (`.github/workflows/<file>`, even one that hasn't run before) at the tip of `ref` (a branch or tag), if it has a `workflow_dispatch` trigger. 422 for an unknown ref. The run shows at once, `queued` (named after the file until the runner reads it).

### Variables
- `GET …/actions/variables` → `{"total_count", "variables": [{name, value, created_at, updated_at}]}`, by name, paged. `GET …/actions/variables/:name` → one. Readers can read them.
- `POST …/actions/variables` `{"name", "value"}` → 201 (409 if it exists). `PATCH …/actions/variables/:name` `{"name"?, "value"?}` → 204 (renames too; 404 if missing, 409 if the new name is taken). `DELETE …/actions/variables/:name` → 204. Writes need write access (`actions:write`; GitHub's fine-grained tokens call it `variables`, ours `actions`).
- Names are letters, digits and `_`, upper-cased, not starting with a digit or `GITHUB_`; values up to 48 KiB; at most 500 per repository and 256 KiB in all. Runs see them as `vars` ([CI.md](CI.md#variables)), not masked.

### Secrets (write-only)
- `GET …/actions/secrets` → `{"total_count", "secrets": [{name, created_at, updated_at}]}`. `GET …/actions/secrets/:name` → one.
- `GET …/actions/secrets/public-key` → `{"key_id", "key"}`: the repository's X25519 public key (base64), made on first use.
- `PUT …/actions/secrets/:name` `{"encrypted_value", "key_id"}` (GitHub's: the value sealed to that key with libsodium's `crypto_box_seal`, base64, as `gh secret set` and Octokit do) or **`{"value": "…"}`** (ours, plain over HTTPS) → 201 created, 204 updated. 422 for a stale `key_id` or a box that doesn't open. Names are letters, digits and `_`, upper-cased, not starting with `GITHUB_`; values up to 48 KiB; at most 100 per repository.
- `DELETE …/actions/secrets/:name` → 204.
- No endpoint ever returns a value. Values go only to the runner, which masks them in every log line.

### Check runs and suites
- `POST …/check-runs` `{"name", "head_sha", "status"?, "conclusion"?, "started_at"?, "completed_at"?, "details_url"?, "external_id"?, "output"?: {"title", "summary", "text"?, "annotations"?}}` → 201 check run. A `conclusion` (`action_required, cancelled, failure, neutral, success, skipped, stale, timed_out`) completes it. Your check runs on a commit form one suite (app `slug` = your name; ours: `creator`).
`output.summary` and `output.text` are at most 65,535 characters each, as on GitHub. 90 days after a check run completes, its `output.text` moves to the archive, along with a job's `steps` if they're over 8 KB (docs/RETENTION.md). `GET` of the check run or job still returns them, read in one R2 get. Lists return `output.text: null` (and `steps: []` for oversized steps), and **ours** `archived_at` says when they moved. Longer is `422` `Invalid request.\n\nOnly 65535 characters are allowed; N were supplied.`
- `PATCH …/check-runs/:check_run_id` the same fields → 200. Jobs' check runs are the runner's: 403.
- **Annotations**, as on GitHub. `output.annotations` takes at most 50 per request (more: 422); send more with further `PATCH`es, and each request's annotations are appended. Each is `{"path", "start_line", "end_line", "annotation_level": "notice"|"warning"|"failure", "message", "title"?, "raw_details"?, "start_column"?, "end_column"?}`. Columns count only when `start_line == end_line`. A wrong one is a 422 naming it. A check run stores at most 1000 (a job's come from its `::error`, `::warning` and `::notice`; `docs/CI.md`). Annotations past the cap are counted, not stored: `output.annotations_count` is every annotation the check run reported, and **ours** `output.annotations_dropped` is how many of them weren't stored. Annotations expire with the log: 90 days after the check run's `completed_at`, or the repository's shorter setting, for check runs from the API too. After that `output.annotations_count` still says how many there were, **ours** `output.annotations_expired_at` says when they went, and `…/annotations` answers `410`.
- `GET …/check-runs/:check_run_id`.
- `GET …/check-runs/:check_run_id/annotations?per_page=&page=` → `[{"path", "blob_href", "start_line", "start_column", "end_line", "end_column", "annotation_level", "title", "message", "raw_details"}]`, in the order they were made, paged with a `Link` header (GitHub's shape: a plain array).
- **Ours:** `GET …/commits/:ref/check-annotations?path=&per_page=&page=` → `{"total_count", "dropped", "annotations": [annotation + "check_run": {"id", "name", "conclusion", "html_url"}]}`. This is not a GitHub route: it reads a commit's annotations in one call, for review (the pull request's Files tab uses it). It covers the newest check run per name and only the current attempt's jobs, sorted by path, then line. `path` narrows it to one file. It is paged (at most 100 a page, as every list). `dropped` counts those the check runs didn't store.
- `GET …/commits/:ref/check-runs?check_name=&status=&filter=latest|all` → `{"total_count", "check_runs": [check run]}`. `:ref` is a branch, tag or commit id. `latest` (default): the newest check run per name and suite, and only the current attempt's jobs. A job's check run also carries ours: `workflow_run_id`, `workflow_name` (its workflow's name) and `event` (its run's event).
- `GET …/commits/:ref/check-suites` → `{"total_count", "check_suites": [{id, head_sha, head_branch, status, conclusion, app, latest_check_runs_count, …}]}`, plus ours: `workflow_run_id`.
- `GET …/check-suites/:id`, `GET …/check-suites/:id/check-runs`.

### Commit statuses
- `POST …/statuses/:sha` `{"state": "error|failure|pending|success", "target_url"?, "description"?, "context"? = "default"}` → 201 status `{id, state, description, target_url, context, created_at, updated_at, creator}`. At most 1000 per commit.
- `GET …/commits/:ref/statuses` → `[status]`, newest first.
- `GET …/commits/:ref/status` → `{"state", "statuses", "sha", "total_count", …}`: the newest status per context; `state` is `failure` if any is `error` or `failure`, `pending` if any is pending or there are none, else `success`.
- **Ours:** `GET …/actions/commit-states?sha=<id>,<id>,…` (full ids, at most 100; `sha` may repeat) → `{"states": {"<sha>": {"state", "total", "failing", "pending"}}}`: each commit's checks rolled up in one call, for lists of commits. It counts the latest check run per name (current attempts only) and the latest status per context; `state` is `failure` if any failed, errored, timed out, was cancelled or needs action, else `pending` if any is still running, else `success` (or `neutral` when none succeeded). Commits with neither are left out.

### Artifacts
What `actions/upload-artifact` stored (`docs/CI.md`, *Artifacts*). An artifact: `id, node_id, name, size_in_bytes, url, archive_download_url, expired, digest ("sha256:<hex>" of the zip), created_at, updated_at, expires_at, workflow_run: {id, repository_id, head_repository_id, head_branch, head_sha}` (`repository_id` and `head_repository_id` are null). Reads need read access; DELETE needs write.
- `GET …/actions/runs/:run_id/artifacts?name=<name>` → `{"total_count", "artifacts": [artifact]}`, newest first, every attempt's, expired ones included (`expired: true`). Paged.
- `GET …/actions/artifacts?name=<name>` → the same, for the whole repository.
- `GET …/actions/artifacts/:artifact_id` → artifact.
- `GET …/actions/artifacts/:artifact_id/zip` → the zip, `application/zip`, streamed from one R2 read, with `content-disposition: attachment; filename="<name>.zip"` and `x-githost-digest`. GitHub redirects to blob storage; we send the bytes (clients that follow redirects get the same thing). 410 if expired; other archive formats 404.
- `DELETE …/actions/artifacts/:artifact_id` → 204.

Artifacts expire after their `retention-days` (1..90, default 90): the repository's alarm deletes their zips and lists them as expired.

### Caches
What `actions/cache` saved (`docs/CI.md`, *Caches*). A cache: `id, ref (the scope: refs/heads/<b>, refs/tags/<t> or refs/pull/<n>/head), key, version, size_in_bytes, created_at, last_accessed_at`. Reads need read access; DELETE needs write; the usage policy needs maintain (tokens: `administration: write`).
- `GET …/actions/caches?ref=<ref>&key=<prefix>&sort=created_at|last_accessed_at|size_in_bytes&direction=asc|desc` → `{"total_count", "actions_caches": [cache]}`. Default sort `last_accessed_at`, `desc`. Paged.
- `DELETE …/actions/caches?key=<key>&ref=<ref>` → `{"total_count", "actions_caches": [cache]}`: the entries with that key (in that ref, if given), at most 1,000. 404 if none.
- `DELETE …/actions/caches/:cache_id` → 204.
- `GET …/actions/cache/usage` → `{full_name, active_caches_size_in_bytes, active_caches_count}` (uploads in progress count toward the size: they hold their space).
- `GET …/actions/cache/usage-policy` → `{repo_cache_size_limit_in_gb, repo_cache_size_limit_in_bytes}`; `PATCH` with either (bytes is ours, for limits under a GB; 1 byte..10 GiB) → 204. Default 10 GiB. A lower limit takes effect at the next save, which evicts down to it.
- `GET …/actions/permissions/artifact-and-log-retention` → `{days, maximum_allowed_days}`. `PUT` `{"days"}` (1..90, admins: `settings:write`) → 204. As on GitHub, this is how long the repository keeps job logs and annotations (from each job's `completed_at`), and the default and maximum `retention-days` for new artifacts. Default 90. A shorter setting expires older logs at the next pass.

### CI events (ours, for now)
- `GET …/actions/events?after=<seq>` → `[{seq, type, action, actor, at, payload}]`, oldest first, 100 at most: `workflow_run` (`requested`, `in_progress`, `completed`), `workflow_job` (`queued`, `in_progress`, `completed`), `check_run` (`created`, `completed`), `check_suite` (`completed`), `status`, with GitHub's webhook payloads. They move to the repository event feed and webhooks when those carry them. Events are kept 90 days (docs/RETENTION.md). An `after` older than that gets `410` `{message, documentation_url, status}`: some events after it have expired. Read the current state (`GET …/actions/runs`), then start again without `after`.

### The runner's door (internal)
`/internal/ci/*`, behind `x-githost-secret`, is the runner's side of the contract in the program repository (`projects/ci/PLAN.md`): read-only upload-pack for checkout (`/internal/ci/git/:owner/:repo`), run registration, job updates and log parts (each answered `{"cancel"}`), and whole logs. Live parts are stored at `ci/live/<key>/<job>/<n>` in R2 (expired after 7 days by a lifecycle rule), whole logs at `ci/<key>/logs/<job>` (`<key>` is the repository's storage key, `r<id>`). A run whose runner reports nothing for 10 minutes is ended by the repository's alarm: its unfinished jobs fail (or end `cancelled` if a cancel was asked for).

Artifacts and summaries, each call at most 3 subrequests whatever the size:
- `POST /internal/ci/artifacts/:owner/:repo/:job_id` `{"name", "size", "digest", "retentionDays", "overwrite"}` → 201 `{"artifactId", "uploadId", "partSize", "url", "expiresAt"}`, starting an R2 multipart upload at `ci/r<id>/artifacts/<id>.zip` (the repository's storage key). `uploadId` is opaque: it carries the R2 key and upload id with a MAC binding them to this repository, artifact and job, so parts, complete and abort make no Repo DO call; echo it unchanged. 409 `{"error"}` if the name is taken in this attempt (without `overwrite`), the run holds 500 artifacts, or the job isn't in the run's current attempt; 400 for a bad name or size.
- `PUT …/:job_id/:artifact_id/parts/:n` with `x-githost-upload-id` and a body of at most `partSize` (64 MiB) bytes → `{"partNumber", "etag"}`. All parts but the last are `partSize` long; the runner sends them one request at a time.
- `POST …/:job_id/:artifact_id/complete` `{"uploadId", "parts": [{"partNumber", "etag"}]}` → `{"id", "size"}`. The stored size must equal the declared one (else 400, and nothing is kept). With `overwrite`, older artifacts of that name in the run are deleted now.
- `POST …/:job_id/:artifact_id/abort` `{"uploadId"}` → `{"ok": true}`.
- `GET /internal/ci/artifacts/:owner/:repo/runs/:run_id` → `{"artifacts": [{"id", "name", "size", "digest"}]}`: per name, the newest of any attempt, for download-artifact.
- `GET /internal/ci/artifacts/:owner/:repo/zip/:id` → the zip, streamed.
- `PUT /internal/ci/summaries/:owner/:repo/:job_id` (markdown, at most 1 MiB, content-length required) → 201; stored at `ci/r<id>/summaries/<job>`.

### `GET /api/v3/search/repositories?q=<query>&sort=updated&order=desc&page=1&per_page=30`

As [GitHub's `/search/repositories`](https://docs.github.com/rest/search/search#search-repositories):
`{total_count, incomplete_results, items: [{name, full_name, private, visibility, owner, html_url, url, description, default_branch, created_at, updated_at, pushed_at, fork, score}]}`.
Words match repository names and descriptions, as whole words or prefixes. Qualifiers: `in:name`, `in:description`, `org:acceptance`/`user:acceptance`,
`repo:<name>`, `pushed:` and `created:` with GitHub's date syntax (`>2026-01-01`, `>=`, `<`,
`<=`, `2026-01-01..2026-02-01`, `2026-01-01`). Qualifiers alone are a valid query
(`q=org:acceptance`). `sort=updated` orders by last push; otherwise best match. A repository is
searchable by name as soon as it's created, before anything is pushed; a new description is
found a few seconds after it's saved. `pushed_at` moves in steps of an hour: a repository pushed
to every minute shows the first push of each hour (the cost of not writing the shared list on
every push). Repositories from before this release show their description, default branch and
`pushed_at` from their next event (a push, an edit, an issue); after an upgrade, descriptions are
filled in within minutes.

### `GET /api/v3/search/commits?q=<query>&sort=author-date|committer-date&order=desc`

As [GitHub's `/search/commits`](https://docs.github.com/rest/search/search#search-commits):
items have `sha`, `html_url`, `commit: {author: {name, email, date}, committer: {…}, message, comment_count}`,
`parents: [{sha, url, html_url}]`, `repository`, `score` (`author`/`committer` accounts are
`null`: commits carry git identities, not GitHost accounts). Searches the commits reachable
from each repository's default branch, indexed shortly after each push there. Words match the
message. Qualifiers: `repo:`, `org:`/`user:`, `author:`/`committer:` (name or email),
`author-name:`, `author-email:`, `committer-name:`, `committer-email:`, `author-date:`,
`committer-date:` (date syntax as above), `merge:true|false`, `hash:<prefix>`. `repo:` is
required (up to 5; see "Search is per repository" above). Commits a force push removes from
the default branch stay searchable. Messages and signatures are read from git for the page
shown, so the index keeps only what a query filters on. `incomplete_results` is `true` while
the commit walk is behind the default branch. 3 subrequests for one repository (credential
check, the repository, the engine), 7 for five.

It searches every repository you hold a role on: your own, your orgs', and those you
collaborate on, private ones included. It answers from your own tenant in 2 subrequests (your
credential and that tenant), with an exact `total_count` and best match, however many
repositories you read. `repo:` (at most 5) must name repositories you can read (422 otherwise),
public ones you hold no role on included; that adds 1 + named repositories + owners for the
access check and one query of the accounts database for the public ones. Best match is
approximate when `repo:` names repositories you hold no role on (their scores come from another
index); `sort=updated` is exact. A site administrator
searches every public repository (the accounts database keeps public repositories' facts) and
their own private ones, 3 subrequests; to reach a private repository they hold no role on, they
name it with `repo:`, which asks that repository's tenant.

### `GET /api/v3/search/issues?q=<query>&sort=created|updated|comments&order=desc`

As [GitHub's `/search/issues`](https://docs.github.com/rest/search/search#search-issues-and-pull-requests):
items are issue objects (`number`, `title`, `body`, `state`, `state_reason`, `user`, `labels`,
`assignee(s)`, `comments`, `created_at`, `updated_at`, `closed_at`, `html_url`, `url`,
`repository_url`; pull requests add `draft` and `pull_request: {url, html_url, diff_url,
patch_url, merged_at}`), plus `repository` and `score`. Words match titles and bodies, or one
comment (every word in the title and body, or every word in a single comment). Qualifiers:
`is:issue|pr|open|closed|merged|unmerged|draft`, `type:issue|pr`, `state:open|closed`,
`draft:true|false`, `author:`, `assignee:`, `mentions:` (an `@login` in the title, body or a
comment), `commenter:`, `review-requested:`, `involves:` (any of those), with a login or `@me`,
`label:` (repeat for all of several), `no:label|assignee`, `in:title|body|comments`,
`comments:` (`>3`, `1..5`), `created:`, `updated:`, `closed:`, `merged:` (date syntax as
above), and `repo:` (required, up to 5; see "Search is per repository" above). Without
`is:issue` or `is:pr` it answers both (GitHub now asks for one; we don't).

Issues need `issues:read` on their repository and pull requests `pulls:read`, each checked by
the repository itself. 2 subrequests for one repository (credential check, the repository), 6
for five. A change is searchable as soon as it's written: the repository indexes its own issues
and comments in the same write. After an upgrade, a repository indexes what it already had in
the background, a page at a time; until it's done, answers from it say `incomplete_results: true`.

**Your involvement, across repositories.** Without `repo:`, `/search/issues` answers for the
items that involve you or an agent you own: at least one of `author:`, `assignee:`, `mentions:`,
`commenter:`, `review-requested:` or `involves:`, each with `@me`, your login, or the login of
an agent you own (someone else's login is 422, as is no person at all). Also: `is:`, `type:`,
`state:`, `draft:`, `label:`, `no:label|assignee`, `comments:`, the date qualifiers, and words,
which match **titles** only (bodies and comments are searched with `repo:`). Items come from
repositories you can still read, with `body: null` (open the item for it). They're kept in your
own inbox, updated when an item changes in a way the search can see (its title, state, labels,
assignees, draft or people): you're involved once you author it, are
assigned, are asked to review, comment, or are mentioned, and so are the owners of agents who
are. `mentions:` counts mentions in the description and in comments. When an item has more than 50 people, the first
50 get its updates. After an upgrade, each repository sends its open items in the background, a
page at a time, at its next activity; closed items enter at their next change. A new comment
alone doesn't send the item again, so `sort=updated`, `updated:`, `comments:` and `sort=comments`
are accurate to the hour: they move when something else changes, or once an hour of activity has
passed. 3 subrequests
(credential check, your readable repositories, your inbox), 4 when you name an agent;
past 500 readable repositories, `incomplete_results: true`.

### `POST /api/v3/search/reindex?after=<name>` (administrators)

Queues up to 50 repositories (by name, after `after`) for indexing: code, then commits (issue
and pull request text needs none: each repository indexes it as it's written). `202 {queued: [names], next}`; call again with `after=<next>` until `next` is null.
For repositories that existed before search did.
