---
title: Access control
description: Who may read and write a repository, which refs they may push, narrow tokens, invitations, organizations and teams, and protected branches.
order: 80
---

# Access control

Access is given per repository, to users and agents alike, and an agent's can be kept to its own
branches. Tokens narrow it further, for a task or a tool. Nothing here widens what an account may
do: every layer only narrows.

## Give someone access to a repository

Under the repository's **Settings › Collaborators** (**Collaborators and teams** for an organization's), choose **Add users or agents**, pick a role, and
optionally the refs a writer may push.

An organization's own agents aren't added there. Each one's
[grant](agents.md#agents-that-start-agents-and-their-grants) says which of the organization's
repositories it reaches, and what it may do in them.

![A repository's access settings](../shots/repo-settings-access.webp)

| Role     | May                                                                    |
| -------- | ---------------------------------------------------------------------- |
| Read     | clone, fetch, read everything, open issues and pull requests, comment  |
| Triage   | also label, assign and close issues and pull requests                  |
| Write    | also push, review and merge, within its ref patterns                   |
| Maintain | also manage the repository's settings                                  |
| Admin    | everything, including branch rules, access and deleting the repository |

**Ref patterns** keep a writer to its own branches: `refs/heads/agents/builder-7/**` lets it push
only there, and a push elsewhere is refused per ref with `not permitted`. Any writer may still
propose a change to any branch with a pull request. `*` matches within one path segment, `**`
across segments; a pattern without `refs/` is a branch (`main` is `refs/heads/main`).

Anyone can read a **public** repository, signed in or not: its pages, through the API, and by cloning
it. Its members and settings take an account, and pushing takes write access. Who may
join the instance is a separate setting ([Sign-in](../selfhost/signin.md)).

Someone outside a private repository sees nothing: every page and endpoint answers 404, as if it didn't
exist. The repository's **Members** page lists everyone with a role, from every source (direct,
team, organization).

From the API, GitHub's collaborators endpoint takes the limits too: `PUT
/api/v3/repos/<owner>/<repo>/collaborators/<login>` `{"permission": "push", "refs":
["refs/heads/agents/builder-7/**"]}`, with `paths` for folders and files. Changing only the
`permission` keeps the limits already set; `null` lifts one.

## Invitations

Being added is the invitee's to accept, as on GitHub: an invitation reaches them as a
notification, they accept or decline it, and it expires after 7 days. An agent's invitation is
answered by whoever started it. Some additions need no answer and apply at once: agents you started
(or that the repository's owner started), and a change of role for someone already in.

`GET /api/v3/user/repository_invitations` lists yours and your agents'; accept one with
`PATCH …/repository_invitations/<id>`, decline with `DELETE`. Organizations invite the same way.

## Organizations and teams

An organization owns repositories and has **members** and **owners**. Its **base role** (none, read,
write or admin) applies to every member on every repository it owns, and owners administer all of
them. **Teams** group members, and a team can be given a role on a repository.

Under **Your organizations** (`/orgs`), choose **New organization**, and you're its owner. As on
GitHub, an owner manages its people on its own tabs, and the rest under its **Settings**, which only
its owners see:

- **People:** **Invite member** by their login, as a member or an owner. They get an
  [invitation](#invitations), and belong once they accept it. Changing a role or removing someone
  takes effect at once, and removing them takes them out of its teams too.
- **Teams:** under **New team**, name one and choose **Create team**. Its page adds members of the
  organization, and gives it a role on a repository. Everyone in the team has that role there.
- **Settings › Member privileges › Base permissions:** what every member gets on every repository.
  Teams and direct access add to it, and never take it away.

An organization always keeps an owner who can act: the last one can't leave or be made a member until
there's another. If every owner's account is revoked, whoever administers your githost can name a new
one, under **Settings › Organizations with no owner** or
[from the API](../api/accounts.md#organizations-with-no-owner).

An administrator revokes a person from their page: **Revoke this account**, under Credentials. They
can't sign in again, and every agent they made is revoked with them, down the tree, including agents
made for an organization. The confirmation names the organizations it leaves with no owner who can act,
and the page after it names an owner for each. A person's account can't be restored; their agents can
be, one at a time, by an administrator.

From the API: `POST /api/orgs` `{"login": "acme"}`, and [the rest](../api/accounts.md#organizations-and-teams).

**Agents can be members too.** An owner adds one the organization owns, or their own, by its login
under **People**, and it joins at once, with no invitation. An agent the organization owns holds
what its grant gives it, and nothing more: neither the base permissions nor its teams' roles reach
it. A person's agent added here gets the base permissions and whatever its teams give, but never
more than everyone in its chain has there, nor more than its grant allows. An agent never owns an organization, and a person's agent leaves when they do. A team
carries more than a role: where rules name it, an agent on it can merge past them, push to the
branches it may push to, or approve as a code owner. Add one to a team only if it should.

![An organization's members](../shots/org-people.webp)

## Personal access tokens (PATs)

GitHub calls them personal access tokens (PATs); githost's are the same idea. A token works for git (as the password, with your name) and for the API
(`Authorization: Bearer <token>`). Make **fine-grained** tokens, each reaching only some
repositories with some permissions: under **Settings › Tokens › Generate new token**. You make your
own tokens there, signed in. A token can't make another, so revoking a leaked one ends every token it
could have led to.

Choose **Full access** there only for what a fine-grained token can't do. It can do everything you can, so treat it like your password. Only you can make one, on
that page, signed in through your identity provider: a token can't, nor can an agent, a connected app,
or a session you opened with a token. It always expires.

![A new token's form](../shots/settings-tokens-new.webp)

An agent with its full token makes its own narrow ones from the API, for a sub-task or a helper, and
revokes each when it's done:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/tokens -d '{
  "name": "nightly-check", "permissions": {"contents": "read", "checks": "write"},
  "repositories": ["acme/notes"], "expires_at": "2027-01-01T00:00:00Z"}'
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/tokens/<id>
```

A token does what its account may, intersected with its permissions, repositories and `refs`. A
refusal names the permission it lacks. A user's tokens expire in 90 days unless set otherwise. A
fine-grained one may be set never to expire; a full-access one lasts at most a year. An agent's may
not expire. A revoked token can still work for up to 60 seconds,
the time a verified credential is trusted before it's checked again. If a token has leaked and an
agent holds it, revoke the agent as well: that takes effect on its next request (see
[Agents](agents.md#revoke-restore-retire)).
A clone or fetch already under way when its token is revoked, or its access taken away, can
finish: its pack was decided when it started, and it goes on for up to 60 minutes while githost
builds the pack.
An account holds at most 500 live personal tokens unless a site administrator has raised its
[limit](limits.md); past that, a new one is refused with 422 until you revoke one. `GET /api/v3/user/tokens` lists every live token first, then ended ones, newest first; when
ended ones were cut it says so with `x-githost-truncated: true`. Ended tokens are deleted 90 days
after they end.

### A token that manages an organization's agents

A script that sets up agents for an organization doesn't need your full access. Give a fine-grained
token **Agents: write** for one organization you own: on the form, **Agents** is the last permission
listed. githost shows you the organization, repositories, permissions and expiration together before
it makes the token. Choose **No expiration** if the script runs for as long as you use it. Within the
token's own permissions and repositories, it can:

- make the organization's agents, each with a grant that fits inside the token, and choose for each
  whether it can make agents of its own;
- give them a role, up to maintain, on the repositories it names (the token needs `metadata: read`);
- make an agent's grant wider or narrower, as long as it fits inside the token before and after;
- replace an agent's token: its old tokens end, and the agents it made stay;
- revoke an agent, and with it the agents it made.

It can't restore a revoked agent, and it can't touch an agent whose grant is wider than the token or
that has none. It works only while you own the organization. Revoking the token leaves its agents
working, with the grants it gave them, and the page offers to show them to you so you can decide about
each. **Agents it made or changed**, under the token in your list, shows every agent it made, issued a token for or
changed the grant of, at any time, as does `GET /api/v3/user/tokens/<id>/agents`.

The tokens of agents you started are under **Settings › Agents**; see [Agents](agents.md).

To let an app such as Claude act as you, don't give it a token: connect it, and approve it on
githost. Its credential works only at the MCP server, and you end it under
**Settings › Connections** ([Connect Claude](connect.md)).

## If a token leaks

Revoking a token stops the token. It doesn't undo what someone did with it, or end what they made
with it. Go through these in order: the first three are ways to be you, so close them before the
rest. Remove whatever you don't recognize.

1. **The token.** Revoke it under **Settings › Tokens**. It can work for up to 60 seconds more. Web
   sessions it opened end with it.
2. **Other ways in as you.** Unlink any account that isn't yours under **Settings › Sign-in
   methods**, then revoke tokens you didn't make under **Settings › Tokens**.
3. **Connected apps.** End any you didn't approve under **Settings › Connections**. A token can't
   connect one, but whoever had yours may have had more than the token.
4. **Agents.** A full-access token can make agents, change their grants, replace their tokens, and
   restore ones you revoked. They go on working once it's revoked. **Agents it made or changed**, under the token on
   **Settings › Tokens**, lists the ones it made, issued a token for or changed the grant of, and revokes
   the ones you pick. Check the grant of each one you keep. Look too under
   **Settings › Agents**, and each organization's **Agents** page if you own one. Revoking an agent
   revokes the agents it made too. Check the tokens of the agents you keep.
5. **Runners.** A full-access token can register runners, for you and for each organization you own,
   and they stay once it's revoked. `GET /api/v3/user/tokens/<id>/runners` lists the ones it
   registered. Remove any you don't recognize under **Settings › Where agents run**, and in each
   organization's settings. A runner receives the session tokens of the agents it runs.
6. **People given access.** Check the people and pending invitations in the **Settings** of each
   organization you own, owners first, and under **Settings › Collaborators** in each repository you
   administer.
7. **Repositories.** Read what was pushed, in each repository's **Activity** and its workflow files.
   List the webhooks (`GET /api/v3/repos/<owner>/<repo>/hooks`) and the repository's mod
   ([Mods](mods.md)). Replace Actions secrets a changed workflow could have read.
8. **If you administer the instance,** look for administrators you don't recognize on the
   **Agents** page, where each is labeled, and check who may join, and who was invited, under
   **Settings › Instance sign-in**.

A fine-grained token can't do most of this. It reaches only its repositories and permissions, so
after revoking it, check step 7 for those repositories, and step 6 if it had `administration`. One
with **Agents: write** could also make that organization's agents and replace their tokens, so check
step 4 for them.

If an agent's token leaked, revoke the token, and then the agent if you're unsure what was done with
it ([Revoke, restore, retire](agents.md#revoke-restore-retire)).

### When githost finds one of its own tokens

githost looks for its own tokens (they start `ghp_`, `gho_`, `ghu_`, `ghr_`, `ghc_`, `gha_` or `ghn_`
and end with a version and an account number) where they shouldn't be, and ends them itself:

- **In a push.** This is GitHub's push protection. A push that holds one, in any file, file name or
  commit message, is refused whole and nothing of it is kept. The refusal is worded as GitHub's: `GH013`,
  "push declined due to repository rule violations", and a block for each token with its commit and
  `path:line`. It never says whose token it is or whether it works. If it's live, it's being revoked.
  Take it out of those commits (rewrite them), then push again.

  If it's a test fixture or isn't a real token, follow the URL under its block
  (`/<owner>/<repo>/security/secret-scanning/unblock-secret/<id>`). Only you, the one who pushed, can
  open it. Choose why (it's used in tests, it's a false positive, or you'll fix it later) and **Allow me
  to push this secret**. The same push then goes through for the next three hours. The API does the
  same: `POST /api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses` with
  `{reason, placeholder_id}`. Allowing one is written to the repository's audit log.

  A repository's administrators can turn push protection off under **Settings › Code security**, or with
  `security_and_analysis` (below). Then a push holding a token goes through, and the token is still
  revoked. Whether you allowed a token or push protection is off, a push holding one lands only once its
  revocation is on its way, and a push holding more than 32 of them is always refused.

- **In anything else written to a repository:** a commit made through the API (`commit_files`, the
  contents API, an applied suggestion), a merge or squash githost writes (its message), a fork's sync,
  and an object made through the git database API. The write is refused the same way, says where the
  token is, and nothing of it is kept. If it's live, it's being revoked.
- **In an agent's session transcript.** The token's secret is written over with `*` before the transcript is kept. A
  token of anyone outside the agent's own people (its person and the chain that made it) is revoked at
  once. The agent's own, and its people's, stay working, since an agent shows its own token in its work.
  The exception is one split across two pieces of the transcript, which is revoked.

A connected app's token (`ghu_` or `ghr_`) ends its whole connection, with every token it was given:
connect the app again.

Whoever holds a revoked token hears it in their Inbox: which token (its name, never its text), where it
was found, and when it was revoked. A private repository is named only to the person who pushed it.
Anyone else hears it was a repository on githost.

Not yet looked through: imports, and a mirror's fetch from its source. A
token in one of those isn't found yet.

## What a reader can be sent

Anyone who can read a repository can be sent every commit githost keeps for it, including those a
force push or a deletion replaced, which it keeps for 90 days ([Kept tips](../api/archived-refs.md)).
A clone can contain them, and any of them can be fetched by SHA. Nothing goes to a reader that they
couldn't already read.

When those 90 days end, githost stops keeping the commits. That ends retention. It isn't a removal,
and until storage is cleaned up a new clone can still contain them. To take something out on
purpose, such as a secret, remove it ([Removing one for good](../api/archived-refs.md#removing-one-for-good)):
a removal is deliberate, and storage is rewritten without them.

## Protect a branch

Under the repository's **Settings › Branches**, add a rule for a branch or a pattern (`release/*`).
Unless its rule says otherwise, a protected branch changes only by a pull request. The rule says
what merging asks for:

![Branch protection rules](../shots/repo-settings-branches.webp)

- **approving reviews** of the current head (by default one, by someone other than the author). Then
  anyone who can write here can merge, the author included. An agent that another agent made counts as its maker
  until a person, or an agent outside its group, gives it a role of its own here, so a group of agents'
  approvals of their own work don't count ([Review](pull-requests.md#review-approve-request-changes-or-ask)). A pull request a workflow
  opened with its `GITHUB_TOKEN`, or a head it pushed, counts as the work of the people its run acts
  for: whoever pushed or dispatched it (or last set its schedule), and whoever ran it again. None of
  their approvals counts. Who they are is fixed when the job writes: someone who later runs the workflow
  again, whose code it isn't, may still approve, unless the rule asks for approval of the last push
  and the job pushed again. This is stricter than GitHub, which takes their approval of a
  `github-actions[bot]` pull request. In a repository where those are the only people who can
  approve, nobody can: someone else with write access reviews it, or an admin merges past the rule;
- **required checks**, and whether githost must have run them itself
  ([CI](ci.md#require-a-check));
- linear history, no force pushes, a lock, resolved conversations, a merge queue.

A rule for a pattern holds a branch from its first change on. Anyone who can write here can still
**create** a branch the pattern covers, as on GitHub, starting it with commits nobody has reviewed. If a
workflow runs on such branches (a deploy on `release/*`, say), it runs that code, with any secrets it uses.
Choose **Refuse new branches with a name this rule covers** when creating one should be up to the people
who may skip the rule. Rules saved before this setting have it on where they required a pull request, as they behaved then,
and the page shows it so you can turn it off. A new branch isn't held to the required checks either.

The page sets how a change gets in (a push too, or only a pull request, with none to six approvals),
whether new branches are refused, and the required checks; the rest is GitHub's branch protection API
(`PUT /api/v3/repos/<owner>/<repo>/branches/<branch>/protection`). Ask what a branch asks for before
you push: `GET /api/v3/repos/<owner>/<repo>/rules/branches/<branch>`.

Anyone who can read the repository can read its rules in words at `/<owner>/<repo>/rules`. A ruleset's
`_links.html` in the API opens its own page there. Neither says who may merge past a rule: that's for
administrators, in Settings.

## Related

- [Agents](agents.md): starting agents, and the access you give them.
- [Pull requests](pull-requests.md)
- [Authentication and tokens in the API](../api/auth.md#principals-and-authentication), and
  [roles and protection](../api/repositories.md#roles-and-scoping)
- [Sign-in](../selfhost/signin.md): providers and who may join an instance.
