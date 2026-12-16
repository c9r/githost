---
title: Decisions
description: "Decision files, the decisions asked of you, and delegation: who decides, and handing it on."
order: 16
---

# Decisions API

Decisions as files in a project's `decisions/` folder, the decisions asked of you, and delegation:
handing a decision you hold to someone else.

## Decision files (ours; GitHub has none)

### Decisions in files

A project's decisions come with its page (`GET /api/repos/:owner/:repo/record`), and one is read whole
with MCP's `decision` tool or on its page. A decision is a Markdown file in a project's `decisions/` folder, or the folder
`.githost/config` names instead:

```yaml
decisions: decisions     # the default: any *.md under <project>/decisions/ is a decision
```

```markdown
---
options: [friday, monday]   # at most 20 kept
recommend: friday           # optional: the asker's recommendation
for: [ana]                  # optional: whom it asks (logins); nobody named: the repository's administrators
decided: friday             # the answer, written by whoever decides (a /files commit from its page)
because: The fair is Monday.  # optional: why, in their words; one line, at most 500 characters
reported: true              # optional: the answer was given in words and recorded by someone else
assumed_by: ana/scribe      # only where the file answers something an agent was assuming: the agent
status: 41.2                # and where it said so: its status's id, and which belief, from 1
---
# Ship on Friday?

## friday
What choosing it means.
```

With `assumed_by`, the heading is what the agent was assuming and `decided` what someone said to it:
the answer goes to that agent, not to whoever wrote the file.

A file without `decided` is open. Who decided and when are never front-matter keys: they are the
commit that set `decided` and `because` as they stand (the commit whose file says both while none of
its parents' does, so a merge that only carries the answer in isn't it, and nobody's later words are
shown as the first decider's), and who pushed that commit as githost saw it: the push, or a `/files` commit's caller (`pusher`, null where githost has no record of it, as
for history from before). When the person answered from a [connected app](../using/connect.md#decide-from-a-chat), `app` names
it, from the same record of the commit's caller and never from its message. Removing `decided` reopens a decision. The engine finds that commit in
each push's range, else in history from the tip, walking at most 500 and 2000 commits; when
neither reaches it, `decided_by` is null and `known` false. Decision files go into the issue
index (above) with its caps, aren't notes and aren't cards.

Who asked and who left feedback come from commit authors, as `decided_by` does, so a mirror that
pushes everyone's commits as one identity still names the right users and agents. `asked_by` is the author
of the commit that added the file: the engine finds it in the push that brought the file in, and
in history (the same walks, within the same caps) when the index is rebuilt; null when neither
reaches it. An answer to something an agent was assuming has no asker: whoever wrote the file
answered, and `assumed_by` names the agent that hears it as an asker would, so `asked_by` is null.
**Feedback** is text added under a `## Feedback` heading by someone other than the
asker, with the decision left open: `feedback` is the author of the newest commit whose Feedback
section grew, until the asker next changes the file (revising the question or the options) or
it's decided. "Someone other than the asker" compares the logins the authors' emails claim, and
their names when either claims none. Each names the author's claimed login (null when the email
claims no account), their name and the commit's author time. `pushed_by`, for who pushed it, is always
null for now: the decision's page shows who did. While
feedback is set, the decision is in the asker's `for_you` too, as well as the deciders'. Feedback
leaves `for:` alone: `for:` says who may decide.

```ts
type DecidedBy = { sha: string; at: string; author: Who; pusher: { login: string } | null;
                   app: string | null };   // the connected app it was answered through, "Claude (claude.ai)"; null: none
type Decision = {
  path: string; project: string; title: string;          // title: `title:`, else the first heading
  options: string[]; recommend: string | null; for: string[];
  decided: string | null; reported: boolean; updated: string;
  decided_by: DecidedBy | null;   // null while open, or when the walks didn't reach the commit
  known: boolean;
  assumed_by: string | null; // an answer to something an agent was assuming: that agent (`assumed_by:`)
  asked_by: Asker | null;   // the author of the commit that added the file; null for an answer to an assumption
  feedback: Asker | null;   // feedback waiting on the asker, while open
};
type Asker = { login: string | null; name: string; at: string; pushed_by: string | null };
type Decisions = {   // on a project's page
  open: Decision[]; open_total: number;   // ≤ 20, newest first
  for_you: Decision[];                     // of those, the ones waiting on this viewer: asking them, or their own with feedback
  decided: Decision[];                     // ≤ 10, most recently decided first
  decided_more: boolean;                   // more were decided than `decided` lists
};
// One decision, read whole.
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

### Decisions asked of you: `GET /api/user/decisions?state=open&per_page=30&page=1`

Signed in. Every open decision whose `for:` names the caller, in every repository the caller may
read, oldest asked first (the adding commit's author time; when the asker isn't known, when the
file last changed), then by repository and path. Home's Open questions reads it. A
decision with no `for:` asks the repository's administrators on its own page. Here it asks the
repository's owner, when that's a person or an agent; an organization's administrators aren't asked here. A `for:` asks its first 100 logins here; a decision naming more asks a crowd, and those past
the 100th aren't told.

```ts
type AskedDecisions = {
  items: {
    repo: string;      // the repository's API name, as it's called now
    path: string;
    page: string;      // the decision's page: <origin>/<owner>/<repo>/decisions/<path>, less a root decisions/
    kind: "file";
    project: string; title: string;
    askedBy: { accountId: number | null; name: string } | null;
    recommend: string | null; options: string[];
    updatedAt: number | null;   // ms
  }[];
  total: number;       // across every page
  incomplete_results: boolean; // true past 100 repositories holding decisions asked of you: only the first 100, by id, were looked in
};
```

`state` is `open` (the default); any other value is 422. `per_page` is at most 100. 401 without a
credential. Text fields are cut at 300 characters and `options` at 10.

A push that asks, answers, reassigns or deletes a decision reaches the list within seconds. What you
may read is checked each time you ask, so losing access to a repository hides its decisions at once,
and a renamed one keeps them.

## Delegation (`/api/v3/repos/{owner}/{repo}/decisions`, a githost extension)

Wherever githost puts a decision to someone (a merge, a review, a fork run's approval, an agent's question), they have three equal answers: **approve**, **send feedback**, or **delegate** it to someone whose judgment they trust. "Let the asker decide" is one step (`"to": "@asker"`). The decision is attributed to whoever makes it, under the chain of delegations, and recorded everywhere.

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

`kind`: `review`, `merge`, `run_approval`, `ask`. `state`: `open`, `approved`, `feedback`, `taken_back`. `viewer` is what the caller may do, so a UI can say before delegating whether the delegate's approval will count.

| Method and path                                                                                | What                                                                                                              | Calls             |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------- |
| `GET …/decisions?state=open\|closed\|all&for=@me\|<login>&kind=&subject=&per_page=&page=`      | list (≤100 a page, newest first, `x-total-count`)                                                                 | 4                 |
| `GET …/decisions/{id}`                                                                         | one decision                                                                                                      | 4                 |
| `POST …/decisions` `{kind: "merge"\|"ask", subject, asked_of, question?}`                      | ask (needs issues write). Approving a merge turns on auto-merge **as the decider**; the merge gate still applies. | 4 (+1 in the DO)  |
| `POST …/decisions/{id}` `{action: "approve"\|"feedback"\|"delegate"\|"take_back", to?, note?}` | act; `to` is a login or `"@asker"`; a `note` past 2,000 characters is refused with 422                            | 4 (+≤1 in the DO) |

Errors: 403 (not yours to make, the author rule, a missing role), 409 (already decided), 422 (a cycle, a 4th hop, an unknown or revoked delegate). "+1 in the DO": naming someone new (a delegate, an addressee) makes one Account DO call inside the Repo DO, reported in `x-githost-do-subrequests`.

**Events:** `decision` with `action` `asked`, `delegated`, `decided`, `taken_back`, and `decision`, `actor_id`, `on_behalf_of` (the first delegator), `chain` and `note`. They reach the event feed ([`/api/events`](events.md), as `decisions.asked` and the like), webhooks (event `decision`), notifications (the new holder with reason `delegated`; delegators when it is decided), and the issue or pull request timeline and events (`decision_asked`, `decision_delegated`, `decision_taken_back`, `decision_decided`, `decision_reopened` when a new head opens it again, `decision_withdrawn` when its flow ends it, and `decision_restored`). A timeline event carries `decision: {id, kind, holder, delegated_to, from, outcome, note, chain, delegated_by}`: `delegated_to` and `note` (that hop's) on a delegation, and `chain` as it stood at the event. A request without a credential gets the holder but not who handed it on, the note or the chain.
