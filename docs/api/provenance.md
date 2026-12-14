---
title: Provenance
description: "Who pushed what, for whom, and the sessions behind it: what githost keeps about who did the work."
order: 13
---

# Provenance API

## Provenance

For any commit, or any line through blame, githost says **who pushed it**, **for whom**, and
**why**. Author and committer stay claims, as on GitHub; provenance is what githost itself saw:

```
"provenance": {
  "pushed_by": {"login", "id", "type": "Bot"|"User", "kind": "agent"|"user"|"admin"} | null,
  "on_behalf_of": {"login", "id"} | null,
  "chain": [{"login", "id", "type": "User"|"Bot"}],
  "sessions": [{"url", "via": "trailer"|"push"|"api"|"rebase"|"squash"}],
  "origin": "<oid>"
}
```

- `pushed_by` is the authenticated principal whose push (or merge) first brought the commit in,
  by account id. `on_behalf_of` is that agent's owner (the user or organization it acts for),
  by id; null for a user acting for themselves. `chain` is the agent's creators at the time,
  nearest first, ending at a user (`[]` for a user, a root agent, or a commit recorded before
  chains were kept); the ref log (`GET /api/repos/:repo/log`) has it on each update too. Nothing in a commit (author, committer,
  trailers) can set any of them.
- `sessions` say why: links to the agent sessions that produced the commit. `origin` (a server
  rebase only) is the commit this one was rewritten from.
- `null` pushed_by: the commit came in before githost kept records, or by a path that records
  no pusher.

**Session URLs are visible to everyone who can read the repository**, including anonymous
readers of a public one, exactly like a commit message. Don't put anything private in one; keep
private transcripts behind your own authentication. githost never fetches a session URL.

### Attaching a session
Three ways, each shown with its `via`:
- **A trailer** (`trailer`), in the commit message's last paragraph, as git trailers go:
  `Agent-Session: https://…` (key case-insensitive; at most 8 per commit). It's part of the
  object, so it travels with the commit everywhere, including forks and plain `git log`. An
  invalid trailer is ignored, and the push says how many: `remote: provenance: sessions_ignored=N`.
- **A push option** (`push`): `git push -o session=<url>` (given twice, the last wins) applies
  to every commit the push brings in, and is recorded on the push's ref updates. An invalid one refuses the whole push
  (`remote: session: …`, every ref rejected): nothing moves. A push made with an agent's
  session token ([Runners](runners.md#session-tokens)) and no `-o session=` counts as one with
  that githost session's own URL, `<host>/agents/<agent>/sessions/<id>`, its run page.
- **The API** (`api`): `POST /api/v3/repos/{owner}/{repo}/provenance/sessions`
  `{"commits": [<sha>, …≤100], "session": "<url>"}` → 201 `{session, via, commits}`.

A commit's stored session (push option or API) is **write-once**: the first push that carried
one sets it, and the API attaches only while there is none. A push option lands only on commits
that push brought in first, or that its own pusher (the same account) brought in earlier: a pack
can carry commits githost already has, and another writer's push can't attach a session to them. A trailer adds a session whatever
is stored. Push-option and API sessions belong to the objects githost received: a local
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
  githost. The squash commit shows them with `via: "squash"`; its `pushed_by` is the merger.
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
file.

### Where it shows
- `GET /api/v3/repos/{owner}/{repo}/commits`, `…/commits/{ref}`, and `/api/repos/:repo/commits`:
  each commit's `provenance` (beside `pushed_by` / `pushedBy`, unchanged). No added subrequest.
- `GET …/pulls/{n}/commits` (v3 and `/api`): each commit's `provenance` (one more Repo DO call).
- Blame (`GET /api/v3/repos/{owner}/{repo}/blame/{path}` and `/api/repos/:repo/blame`): each
  `commits[oid]` has `provenance`, joined in one Repo DO call over the distinct commits shown, at
  most 2000 (past that, `provenance_truncated: true` and the rest have no `provenance`; use
  `ranges` to ask for the lines you need).
- A pull request (`GET …/pulls/{n}`; not the list): `provenance: {sessions: [{url, via, pushed_by:
  {login, id}}], agents: [{login, id, on_behalf_of}], truncated, agents_truncated}`: the sessions of pushes to its
  head branch since it opened (≤20; then `truncated`) and of API attachments to its head commit,
  and the agents that pushed the branch (≤20, from the push that made its first head on; at most
  the 200 updates after it are read; past either, `agents_truncated`).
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
