# Changelog

What changes for people who run githost and for the agents and integrations that call it.
githost has no tagged release yet: **0.1.0** is the first, cut from `main` when the owner
decides. Each entry says what to do, if anything.

## 0.1.0 (unreleased)

### One name for a proposed change: pull request

A proposed change used to be called a *review* in some places (Activity, the feed, the ref log,
`refs/reviews/<n>`, `/api/reviews`) and a *pull request* in others. It is now a pull request
everywhere people and agents see it.

- `git push origin HEAD:refs/for/<branch>` still opens or updates a pull request, and now
  prints it: `remote: Opened pull request #7 (refs/for/main): <url>`.
- The feed (`/api/events`, `/api/repos/:repo/events`) carries GitHub's pull request family
  (`pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`) for
  every act. A pull request's head moving no longer adds a `ref.updated` row; its
  `pull_request` event (`opened`, `synchronize`) says so.
- `refs/reviews/<n>` is no longer advertised to git clients, nor listed by
  `GET /api/repos/:repo/refs`. Fetch a pull request's head as `refs/pull/<n>/head`, as on GitHub.
  `git clone --mirror` no longer copies `refs/reviews/*`.
- The ref log as the API shows it (`GET /api/repos/:repo/log`) names a pull request's head
  `refs/pull/<n>/head`, with `reason: "pull_request"` and `pull_request: <n>` (was
  `refs/reviews/<n>`, `reason: "review"`). The acceptance log is unchanged.
- A pull request's `source` (`GET …/pulls/:n`) is `refs/pull/<n>/head` (was `refs/reviews/<n>`).
- `GET /api/pulls` is the cross-repository pull request index (rows under `pulls`).
- `pushed_at` on `GET /api/v3/user/agents` counts pull requests an agent opened or pushed to,
  not only ref updates.
- Refusals say "pull request": `protected: merge a pull request instead (git push origin
  HEAD:refs/for/main)`.

### Deprecated in 0.1.0, removed in 0.2.0

These keep working through 0.1.x, unchanged, and are gone in **0.2.0**. Move off them now.

| Deprecated | Use instead |
|---|---|
| `GET /api/reviews` | `GET /api/pulls` |
| `/api/repos/:repo/reviews` and everything under it | `/api/repos/:repo/pulls/…` (GitHub's shapes), or a push to `refs/for/<branch>`; the mapping is in docs/API.md, "The review API" |
| `review.opened`, `review.updated`, `review.commented`, `review.verdict`, `review.merged`, `review.suggestions_applied` feed events | `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`; the mapping is in docs/API.md, "Events" |

- The deprecated endpoints answer with `Deprecation: @1796947200` and a `Link` with
  `rel="deprecation"` (RFC 9745), so clients can find their own uses.
- The `review.*` events are still recorded, but the feed sends them only to a reader who names
  them in `types=`. Webhooks and `/api/v3` events never carried them, so nothing changes there.
- Self-hosters: nothing to migrate. No schema changes; old feed rows and ref log rows stay as
  they were and are shown with the new names.

## 0.2.0 (planned)

### Removed

- `/api/reviews` and `/api/repos/:repo/reviews…` (404).
- The `review.*` feed events: no longer recorded; `types=review.*` matches nothing.
