---
title: Decisions API
description: "Merge, review and run-approval decisions, and delegation: who decides, and handing it on."
order: 16
---

# Decisions API

Decisions on pull requests (a merge, a review, a fork run's approval) and delegation: handing a
decision you hold to someone else.

## Delegation (`/api/v3/repos/{owner}/{repo}/decisions`, a githost extension)

Wherever githost puts a decision to someone (a merge, a review, a fork run's approval), they have three equal answers: **approve**, **send feedback**, or **delegate** it to someone whose judgment they trust. "Let the asker decide" is one step (`"to": "@asker"`). The decision is attributed to whoever makes it, under the chain of delegations, and recorded everywhere.

**Delegation never bypasses protection:**

- Only the current **holder** acts, matched by account id (a re-registered login is someone else).
- The final decider is checked against the **author rule** whatever the chain: the change's author, and Bots the author owns, can't approve it, delegated or not (a user doesn't approve their own work through their own agent). A Bot's owner is matched by account id where both ids are kept (a re-registered login is someone else), and by login only on rows from before. The same rule holds for direct reviews and fork-run approval.
- **An agent's owner may approve the agent's work, and it counts** toward required approvals: a user's review of their agent's change is the review that matters most. Agents with the same owner may review each other; they are different principals. Whether a repository wants more than that (two approvals, a code owner, a merger who approved) is its protection's to say.
- **No role is raised:** a merge or run approval needs the decider's own write access; a review approval without write is recorded with `counts: false`.
- A decision is delegated at most 3 times, never to the change's author, or to anyone who already had the decision; anyone who delegated it can **take it back** while it is open.
- **Approving or answering a review decision gives the review**, so it takes what a review takes: a token with pull requests write (issues write alone is refused), and for an approval, a base branch inside the caller's ref scope.
- An approved merge decision is for the head it approved, on the base it was approved for: a new commit, or a push by someone without write access, turns its auto-merge off and opens the decision again; auto-merge checks the approval again at the merge itself, so a retarget in between refuses it.
- **Run approval:** a run held for approval (a fork's) asks a `run_approval` decision of the repository's owner when that's a user, else its first admin or writer; it can be delegated like any other. Approve the run itself (`POST …/actions/runs/{id}/approve`, which sends it to the runner); that settles the decision as the approver, with its chain. Approving it through `/decisions` answers 409. The pull request's author and the author's own Bots can't approve its run (403), delegated or not.
- **Code owners' reviews can't be delegated yet:** under `require_code_owner_reviews`, an approval satisfies an owner set only when the approver is in it, so a code owner's review delegated to someone outside the set doesn't satisfy it. The delegate's approval still counts toward the review count.
- The merge gate's reasons cite the chain: a counted approval as `kim (delegated by lee)`, one that doesn't count on this base as "not counted on main: …".
- GraphQL's `PullRequestReview` has `delegatedBy: [Actor!]!`, the same list as REST's `delegated_by` (empty for a review made directly).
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

`kind`: `review`, `merge`, `run_approval`. `state`: `open`, `approved`, `feedback`, `taken_back`. `viewer` is what the caller may do, so a UI can say before delegating whether the delegate's approval will count.

| Method and path                                                                                | What                                                                                                              | Calls             |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------- |
| `GET …/decisions?state=open\|closed\|all&for=@me\|<login>&kind=&subject=&per_page=&page=`      | list (≤100 a page, newest first, `x-total-count`)                                                                 | 4                 |
| `GET …/decisions/{id}`                                                                         | one decision                                                                                                      | 4                 |
| `POST …/decisions` `{kind: "merge", subject, asked_of, question?}`                               | ask (needs issues write). Approving a merge turns on auto-merge **as the decider**; the merge gate still applies. | 4 (+1 in the DO)  |
| `POST …/decisions/{id}` `{action: "approve"\|"feedback"\|"delegate"\|"take_back", to?, note?}` | act; `to` is a login or `"@asker"`; a `note` past 2,000 characters is refused with 422                            | 4 (+≤1 in the DO) |

Errors: 403 (not yours to make, the author rule, a missing role), 409 (already decided), 422 (a cycle, a 4th hop, an unknown or revoked delegate). "+1 in the DO": naming someone new (a delegate, an addressee) makes one Account DO call inside the Repo DO, reported in `x-githost-do-subrequests`.

**Events:** each move of a decision is recorded in the repository's event feed ([`/api/events`](events.md)) as `decisions.asked`, `.delegated`, `.taken_back`, `.decided`, `.reopened`, `.withdrawn` or `.restored`, with the decision's id, `kind`, `subject` and `outcome` (never its note, which is on the decision). It notifies whom it names: the new holder with reason `delegated`, the asker, and each delegator when it moves. Closing an issue or pull request withdraws its open decisions, and a new commit on an approved merge's head reopens it.

**Not built:** decisions don't reach webhooks (there is no `decision` webhook event), and REST's issue and pull request timelines don't list them: githost's own pages show them on the timeline, but `GET …/issues/{number}/timeline` has no `decision_*` items. REST's review object doesn't carry `delegated_by`; GraphQL's `PullRequestReview.delegatedBy` and the decision itself do. These won't be added to this API: delegation is moving onto GitHub's review requests (whoever is asked to review can hand the request on, with the chain kept and taken back), and the separate decision object goes with that change, so the events will be GitHub's review-request events.
