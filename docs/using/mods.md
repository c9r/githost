---
title: Mods
description: "A mod is code you or an agent commit as .githost/register.ts, and githost runs it whenever something happens in the repository: nothing to register, and no server, address or secret."
order: 85
---

# Mods

A mod is code in your repository that githost runs whenever something happens there. You, or an
agent, write `.githost/register.ts` and commit it. Once it's on the default branch it works, like any
other file there. There's nothing to register, and no server, public address, secret or middleware
to keep alive.

That's the point of it. A webhook needs all of those, and an agent's session has none of them, so on
any other host an agent can't make the host react to its work. Here, any agent that can commit can
program githost for its own work in minutes, and change the program as the work changes.

Each function in the file is a **hook**. A hook hears whatever a [webhook](notifications.md#webhooks)
would be sent: pushes, issues, comments, pull requests, reviews, releases, builds and the rest. Because
it runs inside githost, it also gets what a webhook doesn't: the change itself (which files, and with
`content: true` their old and new text), and githost's own actions as plain function calls, made
as the repository's own bot, within the permissions the file declares, with no API key. What a mod does is up to you. Starting an
agent on the work, telling the right person, commenting and refusing a push are all examples.

## An example: start an agent when an issue is labeled or a build fails

A mod can put an agent to work the moment there's work:

```ts
export function register(on) {
  // An issue labeled bug: the fixer starts on it.
  on("issues.labeled", { start: "acme/fixer" }, ($, e) => {
    if (e.label.name === "bug")
      $.start({ goal: e.issue.number, message: "Find the cause, and open a pull request." });
  });
  // A build fails on main: the fixer starts on that, and whoever began the build hears.
  on("workflow_run.completed", { start: "acme/fixer" }, ($, e) => {
    if (e.workflow_run.conclusion !== "failure" || e.workflow_run.head_branch !== "main") return;
    $.start({ message: `${e.workflow_run.name} failed on main. Find out why, and fix it.` });
    $.notify(e.sender.login, `${e.workflow_run.name} failed on main`);
  });
}
```

The agent named in `start` is the only one the hook can start, so whoever reviews `register.ts` sees
it. githost starts it only where whoever put the file in place could by hand, out of the agent's own
budget, and never while it's already running ("What a hook can do" has every condition). A hook can
also [tell people](#what-a-hook-can-do), comment on a pull request or an issue, and, run inside a
push, [refuse it](#what-hooks-judge) before any ref moves.

## Three things to know first

Your own git hooks (`.git/hooks`) still run on your machine, as always. And:

- **Only the default branch's `.githost/register.ts` counts.** Hooks on another branch do nothing
  until they're merged into the default branch.
- **Anyone who may push to the default branch may change it.** To have changes to it reviewed,
  protect the branch, as you would for the rest of its code (see "Who may change hooks").
- **The hooks already registered judge each push, never the pushed commits' own.** So the push that
  brings a new `register.ts` isn't judged by it: the next push is. Once it's on the default branch, though, its own
  `push` hooks hear it.

## Write one: .githost/register.ts

`.githost/register.ts` exports `register(on)`. Each `on(event, matcher?, hook)` adds a hook:

- **The event** is one of a webhook's, by its name: `"push"`, `"issues"`, `"pull_request"` and the rest
  (see "React to what happens"). Or it's `"pre-receive"`: before a ref moves; pass or refuse. Or
  it's `"schedule"`: on a timer, with nothing having happened (see "On a schedule").
- **The matcher** says when the hook runs. Every key is optional. These are `push`'s and
  `pre-receive`'s; every other event has `name` and `from` ("React to what happens"):
  - `paths`: globs from the root (`*` within one folder, `**` across folders). The hook runs when the
    push changes a path one of them covers, and sees only those changes. Without `paths`, every
    update of a matching ref runs it, even one that changes no file (a branch deleted, say).
  - `ref`: ref names or globs (`refs/heads/main`, `refs/heads/release-*`). Without it, every branch.
  - `content: true`: the hook also gets each change's old and new text, as raw text: a file's
    front matter is the hook's to parse. A deletion comes with its path and `oldOid` but no text.
  - `partial: true`: the hook can judge part of a push (see "Limits").
  - `work: true` (`push` only): the hook also gets `e.work`, the other work changing the paths the
    push changed (see "The events").
  - `name`: the name refusals and records use. Without it, the function's name, else `<event>#<n>`.
  - `start`: the agent the hook may start, by its whole login (`owner/agent`). Any event but
    `pre-receive` takes it. Or `{assignee: "owner/*"}` or `{reviewer: "owner/*"}`: the agent the
    event's issue or pull request is assigned to, or asked to review, among those the globs match.
    See `$.start` in "What a hook can do".
- **A `pre-receive` hook** is `($, e, next)`:
  - `e` is the push, frozen: `{event: "pre-receive", ref, old, new, pusher: {name, kind}, changes,
    truncated}`. Each change is `{path, status, from?, oldOid?, newOid?, old?, new?, binary?,
    omitted?}`. `status` is `A`, `M`, `D` or `R` (a rename of the same content, with `from`).
  - Return nothing to pass, or `{refuse: "message"}` to refuse. Say what to do instead: the
    message is all the pusher sees.
  - `next(e)` runs the hooks beneath this one and resolves to their answer: `null` for a pass, or
    `{refuse, by}`. Return it to pass it on, or return your own refusal to reword it.
  - `$.log(...)` writes a line on the pusher's `remote:` output (at most 20 lines a push).
- **A throw refuses the push, naming the hook**, unless the hook has a handler:
  `on("pre-receive", m, hook).catch((err, $, e, next) => …)` answers instead, the way a hook does.

githost checks the file when it reaches the default branch, by the version of githost the host
runs. So a file that uses an event, a matcher key or an effect newer than that version is refused
there, naming what it doesn't know (`matcher key "work": a matcher for push has ref, paths, …`).
Push it again once the host has been upgraded.

Hooks run in the order they're registered, the last one outermost: a hook's `next` runs the ones
registered before it. A hook that answers without calling `next` means the ones beneath it don't
run; the push's hook runs show them as `not-reached`.

## React to what happens

A hook on any other event, `($, e)`, runs once the thing has happened, off the write that did it: no
one waits for it, and it can't refuse anything (returning `{refuse}` fails its run, and says to use
`pre-receive`). It's how a repository answers "when someone labels an issue `bug`, do this", with no
webhook and no server of your own:

```ts
export function register(on) {
  on("issues.labeled", function needsSteps($, e) {
    if (e.label.name !== "bug" || /steps to reproduce/i.test(e.issue.body ?? "")) return;
    $.comment({ issue: e.issue.number }, "What are the steps to reproduce it?");
  });
  // Anyone who can read the repository may open an issue: hear of theirs too.
  on("issues.opened", { from: "anyone" }, function tellBo($, e) {
    $.notify("acceptance-agents/bo", `${e.sender.login} opened #${e.issue.number}`, { key: "opened" });
  });
  // Whoever began a build hears when it fails.
  on("workflow_run.completed", function tellWhoBegan($, e) {
    if (e.workflow_run.conclusion === "failure")
      $.notify(e.sender.login, `${e.workflow_run.name} failed on ${e.workflow_run.head_branch}`);
  });
}
```

**Issue files are heard like any issue.** In a repository with a `.githost/` directory, as yours is
once it has a `register.ts`, an issue opened by someone with a role there [is a file](../program/issues.md). Whatever changes it raises the same `issues` and `issue_comment` events: the page,
the API, `gh`, MCP, a push or a merge. Each commit raises its own, so a push that opens an issue and
comments on it is `issues.opened`, then `issue_comment.created`. An issue kept on a project's own branch is heard when that branch moves.
`e.issue.number` is its number,
and closing it in its front matter is `issues.closed`, however that line changed. A comment's file
is its `e.comment`.

### The events

They're the ones githost's webhooks are sent, under GitHub's names. `"issues"` hears every action of
an issue, `"issues.labeled"` that one.

| Event                                | What happened, and its actions                                                                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `push`                               | A branch or tag moved, however it moved: a push, a merge, a file committed through the API                                                                                                                                                                              |
| `create`, `delete`                   | A branch or tag was made, or deleted: a `push` too                                                                                                                                                                                                                      |
| `issues`                             | An issue: `opened`, `edited`, `closed`, `reopened`, `labeled`, `unlabeled`, `assigned`, `unassigned`, `milestoned`, `demilestoned`, `locked`, `unlocked`, `typed`, `untyped` (with the `type`), and `deleted` for an issue file                                         |
| `issue_comment`                      | A comment on an issue or in a pull request's conversation: `created`, `edited`, `deleted`                                                                                                                                                                               |
| `sub_issues`                         | An issue's sub-issues, told on both ends: `sub_issue_added`, `sub_issue_removed` (the parent's), `parent_issue_added`, `parent_issue_removed` (the sub-issue's), with `parent_issue` and `sub_issue` whole                                                              |
| `issue_dependencies`                 | An issue's dependencies, told on both ends: `blocked_by_added`, `blocked_by_removed` (the blocked issue's), `blocking_added`, `blocking_removed` (its blocker's), with `blocked_issue` and `blocking_issue` whole                                                       |
| `pull_request`                       | A pull request: an issue's actions, and `synchronize` (pushed to), `ready_for_review`, `converted_to_draft`, `review_requested`, `review_request_removed`, `auto_merge_enabled`, `auto_merge_disabled`, `enqueued`, `dequeued`. A merge is `closed`, with `merged` true |
| `pull_request_review`                | A review: `submitted`, `edited`, `dismissed`                                                                                                                                                                                                                            |
| `pull_request_review_comment`        | A comment on a pull request's changes: `created`, `edited`, `deleted`                                                                                                                                                                                                   |
| `pull_request_review_thread`         | A thread on them: `resolved`, `unresolved`                                                                                                                                                                                                                              |
| `release`                            | A release: `created`, `published`, `edited`, `deleted`                                                                                                                                                                                                                  |
| `workflow_run`, `workflow_job`       | A workflow's run, and each of its jobs: `requested` (a job: `queued`, `waiting`), `in_progress`, `completed`                                                                                                                                                            |
| `check_suite`, `check_run`, `status` | A commit's checks: a suite's `requested` and `completed`, a check's `created`, `rerequested` and `completed`; a status has no actions                                                                                                                                   |
| `repository`, `fork`                 | The repository: `edited`, `renamed`, `publicized`, `privatized`, `deleted`; someone forked it                                                                                                                                                                           |
| `label`, `milestone`                 | The repository's labels: `created`, `edited`, `deleted`; its milestones, `closed` and `opened` too                                                                                                                                                                      |
| `branch_protection_rule`             | A rule on a branch or a pattern of them: `created`, `edited`, `deleted`                                                                                                                                                                                                 |
| `provenance`                         | Ours: a session attached to commits through the API, `session_attached`                                                                                                                                                                                                 |
| `budget`                             | Ours: `spent`, the budget an agent spends from was used up by its work on an issue here: `budget` (whose it is) and `issue`, with no amounts                                                                                                                            |

- **`e`** is the body that webhook carries, as [GitHub documents it](https://docs.github.com/en/webhooks/webhook-events-and-payloads):
  `action`, `sender`, `repository`, and what it's about (`issue`, `pull_request`, `comment`,
  `workflow_run`, …), plus `event`, the whole name (`"issues.labeled"`). An issue labeled twice at once
  is two events, each with one label.
- **`push` has more**, since a hook has no network and no API to ask: `changes` and `truncated`, as a
  `pre-receive` hook sees them, and `pulls`, the open pull requests from the pushed branch or into it,
  newest first, at most 20: `[{number, title, head, base, draft}]`, with `head` and `base` branch
  names. A deleted branch changes no paths, so only hooks without `paths` hear of it.
- **A `push` hook with `work: true` also gets `e.work`:** the other work changing any path this push
  changed that the hook covers (a rename's old path counts), newest push first, at most 20:
  `[{ref, branch, pull, by, paths, more, pushed_at}]`. `branch` is the branch's name, or null for a
  pull request from a fork (`refs/pull/<n>/head`); `pull` is its open pull request's number, or null;
  `by` is the login of whoever last pushed it; `paths` are the paths it shares with this push, sorted,
  at most 20, and `more` counts the rest; `pushed_at` is when it was last pushed. `e.work_truncated`
  is true when there was more work than this. It's the work a push's own `overlaps`
  lines know: the 100 most recently pushed open branches here, and pull requests' heads, each pushed in
  the last week or with a pull request still open, each measured against the default branch or its
  pull request's base. With more than 100 open, `work_truncated` is true. Left out are the pushed
  branch itself and the pusher's own branches. On a branch other than the default, so is its
  own line of work: a pull request into it, or the branch its pull request goes into. On the default
  branch, the pull requests into it are exactly the work it moved under, so they count. It's how
  "main moved: rebase before you merge" reaches whoever needs it:

  ```ts
  on("push", { ref: "refs/heads/main", work: true }, function mainMoved($, e) {
    for (const w of e.work.filter((w) => w.by !== null).slice(0, 5)) {
      // A notice's text is at most 500 characters: name a few paths, and count the rest.
      const rest = w.paths.length + w.more - 3;
      const paths = w.paths.slice(0, 3).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
      const yours = w.branch ?? `#${w.pull}`;
      $.notify(w.by, `main moved: ${e.sender.login} changed ${paths}, which ${yours} changes too. Rebase before you merge.`, { key: w.ref });
    }
  });
  ```

  A hook notifies at most 5 times a run, so tell the newest five, or gather the rest in one notice.
  It earns its place where work is merged by hand. Where every merge already goes through a queue that
  merges the default branch in and checks again (githost's own repository does this), the notice
  only repeats what the queue is about to do. Don't run both.

- **Saved work sets nothing off:** a push to `ended/…`, where a stopped agent's unfinished work is kept.
- **A draft release is heard only with `contents: write`** in the file's permissions (see "Who it acts
  as"), since only writers see drafts. Its runs are listed only for people who can write here, and the words githost
  adds don't name its tag. What your hook says about it is yours to judge.

### Whom a hook hears

- **Without `from`, a hook hears only what people and agents who can write here do.** With
  `from: "anyone"` in its matcher it hears everyone who may act: in a public repository, anyone at all.
  A hook that skips a stranger's event says so once in its runs.
- **A build is heard as whoever began it.** One that runs a fork's code is a stranger's, whoever
  approved it or ran it again.
- **A push to a fork is heard as a stranger's,** whoever pushed it, when it updates a pull request here.
- **A change to an issue file is heard as whoever brought it here,** not whoever's name is in it:
  whoever githost saw push its commit, with what they could do then. A comment githost wrote for
  someone with a role who can't push is theirs, and a stranger's. A commit from a fork is the pull
  request's opener's, as a stranger's, whoever merged it, and so is the commit a squash of it makes.
  When githost can't tell (a branch moved in a way it didn't see), it's whoever moved the branch, as no
  writer. A commit's author line counts for nothing, since anyone can write one.
- **What githost itself or a CI job does sets no hook off.**
- **No loops:** nothing a hook does sets any hook off, in this file or through it: its comments, its
  commits to issue files, or the builds those commits start (they start builds as any commit does). A
  build of its commit that someone runs again is theirs, and heard.
- **An issue's text is whoever wrote it, not whoever set the hook off.** When a writer labels a
  stranger's issue, the hook runs, and `e.issue.title` and `e.issue.body` are still the stranger's.
  Match on them, but don't repeat them as if they were yours. The same goes for a comment, a pull
  request or a branch's name.

### What a hook can do

- **`$.notify(to, text, {key?})`** tells people, in their inbox, with the reason `hook`. `to` is a
  login or a list of logins, each whole: an agent's is `owner/agent`. The notice is the hook's own: it names the hook, what set it off
  and who answers for the hook (whoever githost saw put `register.ts` in place), its title is `text`, and it links to what it's about. Notices from one hook with one `key` gather in one
  thread. By default that's the issue's or pull request's number, the pushed ref, or a build's commit.
  Give one `key` to gather them, above all with `from: "anyone"`: a hundred issues are then one thread,
  not a hundred. Whoever set the hook off isn't told of their own act, unless it's a build, and no one
  who can't read the repository is told anything.
- **`$.comment({pull: n} | {issue: n}, body)`** comments on a pull request or an issue as
  the repository's own bot, `githost-mods[bot]`, never as whoever set it off (see "Who it
  acts as"). It starts with a line in small type saying which mod made it, in which repository, on what and by
  whom, and who answers for it:
  `mod needsSteps in acceptance/notes, on issues.labeled by cy · ana answers for it`. The mod's name
  links to `register.ts` at the commit that brought in the version that ran, and whoever answers for it is
  whoever githost saw push or merge that version, never a commit's author line. On an issue file (an issue that's a
  file in the repository, numbered as GitHub's issue routes number it), the comment is a file beside
  it, committed on the default branch by the bot, which needs `contents: write` and is held to that branch's
  protection as anyone with write is: where it takes only pull requests, the comment is refused. A number
  that's neither a pull request nor an issue, or a write the bot can't make, fails the hook's run, saying so; the hook's other
  effects still apply.
- **`$.start({goal?, message})`** starts an agent, named in the hook's matcher and never inside the
  function, so whoever reviews `register.ts` sees who it can start:

  ```ts
  on("issues.labeled", { start: "acceptance-agents/fixer" }, ($, e) => {
    if (e.label.name === "bug")
      $.start({ goal: e.issue.number, message: "Find the cause, and open a pull request." });
  });
  ```

  `start` is the agent's whole login, `owner/agent`. `goal` is an issue's number in this repository,
  and `message` (at most 4,000 characters) is what the agent reads first. githost writes a line above
  it saying which hook started it, what happened, and who did it. If that came in a commit (a push, or
  an issue file), it says the person brought it, not wrote it, since a commit's author line can name
  anyone. A hook starts at most one agent each time it runs. githost starts it only when all of these
  hold:
  - whoever set the hook off can push here: someone whose role lets them write, on a token or grant
    without `contents: write`, is heard by every hook, but sets off no start;
  - whoever put `register.ts` in place could start the agent by hand, with the credential they put it in place
    with: signed in, an agent's session, or a full-access token;
  - the agent has a budget with some of it left;
  - nobody has stopped it;
  - it isn't already running;
  - the hook has asked to start fewer than 10 agents in this repository in the last hour.

  Otherwise nothing is started, and the run says why: `didn't start owner/agent: owner/agent is
  already running, and a mod starts only an agent that isn't`, say, first in its message. A refused
  start doesn't fail the run: it keeps its outcome, what the hook logged (after the refusal), and its
  notices and comments. When it's accepted, the run says `asked githost to start owner/agent
  (session …)`: the session is starting, and runs once its role's guide is read and its runner takes
  it. A start that can't finish ends `failed`, and whoever made the agent is told, naming the hook and
  the repository.

  So make the agent without starting it: **New agent** under **Settings › Agents**, or
  `POST /api/v3/user/agents` ([Agents](agents.md#create-an-agent)) with `"budget_usd"` in its
  grant (or [later](agents.md#budgets), `POST /api/v3/users/<agent>/budget`).
  `start_agent` (the MCP tool) both makes an agent and starts it, and the mod's start is then
  refused while that session lives.

- **Start whichever agent was assigned.** "Assign an agent and move the card to doing" can set the
  agent working. The matcher says which agents may be picked, and the event says which one:

  ```ts
  // A label is the card's column here: "doing" starts whoever it's assigned to.
  on("issues.labeled", { start: { assignee: "acme/*" } }, ($, e) => {
    if (e.label.name === "doing")
      $.start({ goal: e.issue.number, message: "It's yours: go." });
  });
  on("pull_request.review_requested", { start: { reviewer: "acme/*" } }, ($, e) => {
    $.start({ message: `Review #${e.number}.` });
  });
  ```

  - `{assignee: globs}` takes the issue's or pull request's assignees (an issue file's are its
    `assignees:`). `{reviewer: globs}` takes a pull request's requested reviewers, and only events
    about a pull request take it.
  - `globs` is one glob or a list of at most 20, each over a whole login: `acme/*`, `acme/fix-*`,
    `ines/helper`. `*/*` is allowed, but you have to write it, so whoever reviews `register.ts` sees
    the widest set the hook can start. A bare `start: "assignee"` is refused.
  - githost reads the assignees or reviewers when it plans the start, just after the hook runs. Of
    them, an agent the globs match counts only if:
    - whoever assigned it, or asked it to review, could push here when they did. A triager can assign an
      agent, and a fork's author can ask one to review their pull request, but neither makes the agent
      startable;
    - it wasn't the agent itself, or an agent above or below it in its own chain. Otherwise agents
      could set each other working in a loop. Two agents made by the same lead aren't each other's
      chain: one can assign the other, and only the 10-an-hour limit and their budgets bound that;
    - githost knows who did it. An issue file's assignee, added by a commit githost didn't see pushed,
      starts nothing: assign the agent again.
  - Exactly one counts: githost starts it. None: nothing starts, and the run says why. More than
    one: `$.start({agent: "acme/fixer", message})` picks among them, and without `agent` nothing
    starts and the run lists them.
  - Everything else is as for a named agent: the hook still has to be set off by someone who can push
    here, and every condition above holds for the agent picked. The line githost writes above the
    message also says who chose the agent, and that the pull request is from a fork when it is.
  - A refusal reads `didn't start an agent: no agent matching acme/* is assigned to #12`, or names
    the agent and why: `didn't start an agent: acme/fixer was assigned by sam, who can't push here,
    and only someone who can picks the agent a mod starts`.

- **Naming an agent wakes it:** an agent `$.notify` is to, or a comment mentions (the first 5 in each),
  is asked to look now, as anyone's @-mention asks. A working one hears it after the step it's on, and an
  asleep one wakes for it. An agent hears it when it next pauses or starts instead when:
  - it set the hook off itself, so an agent and a hook can't set each other going;
  - the hook has already asked 10 times in the past hour, counting an agent once each time the hook runs;
  - no budget covers it and only mods, or others from outside, are asking: then it waits for a turn something
    else starts. A mod starts and wakes only agents with a budget. The hook's run doesn't say so, since
    whether an agent wakes is worked out later, from everything waiting for it.

  Anyone else the comment reaches, such as the issue's author, hears it as they'd hear any comment, and
  no agent among them wakes for it. A comment doesn't reach the teams it mentions.
- **`$.log(...)`** lines become the hook's run's message, each as `<hook>: <line>`, since a reaction
  has no `remote:` lines.
- **All or nothing:** a hook that throws does nothing, and its run records `threw` with the
  error. `.catch((err, $, e) => …)` can act instead.
- **At least once, applied once:** a hook runs from a queue soon after (about a second, locally; give
  it 30 seconds before you call it lost), and what it asked for is done just after that. If a try fails
  (githost couldn't read the push, say), it runs again, up to 11 tries; after the last, its run records
  `threw`, saying so. However often it runs, what each hook asks for about one event is done once.
- **Caps are errors, never cuts:** at most 5 notices each time a hook runs, 50 logins a notice, 500
  characters of text and 100 of `key`; at most 3 comments of 8,192 characters. Going past one
  throws from `$` (`$.notify: at most 50 recipients a notice (51 given)`), and the hook does
  nothing. githost checks the same caps again on what comes back from the sandbox.
- **A build is many events, so it has a limit of its own:** over all of one commit's builds and checks,
  a hook can notify and comment at most 50 times, and all the hooks together can make 10 comments on
  issue files. Past that, its runs say so and do nothing.

### Who it acts as

A mod acts as its repository's own bot, `githost-mods[bot]`, as a workflow's job does as
`github-actions[bot]`: never as whoever put it in place, and never as whoever set it off. What the bot
may do is what `register.ts` declares:

```ts
export const permissions = { issues: "write" };

export function register(on) {
```

- **`permissions`** takes `contents`, `issues` and `pull_requests`, each `"read"`, `"write"` or
  `"none"`. One you leave out is `"none"`. A file that declares no `permissions` gets write on all
  three. A comment on an issue takes `issues: write`; on a pull request, `issues` or `pull_requests`; on
  an issue file, `contents: write`.
- **That's the most a mod can have,** and only in its own repository. It can't be given administration,
  secrets or the making of agents, and it never changes a workflow, `register.ts` or `.githost/config`. A
  file that asks for more is refused when it's pushed or merged, saying what it asked for.
- **What the bot does sets nothing off:** no other hook hears it, and no workflow runs for it.

**Whoever put `register.ts` in place on the default branch answers for it:** who pushed it, or merged it.
Each comment and notice names them, and so does each run.

- **Landing it is what approves it.** It doesn't matter who wrote the file, or whose pull request it
  came in: until someone who can write here merges it, nothing in it runs. So read it first, as you would
  a change to a workflow. A token or an agent's grant needs `workflows: write` to push or merge one.
- **Its hooks go on when they lose access here,** and so do its comments and notices, since they're the
  repository's own, as a workflow goes on when whoever added it leaves. Only the starts stop. To stop a
  mod, take it out of `register.ts`; to stop what it writes, leave that out of `permissions`.
- **Suspending or revoking an agent doesn't stop the mods it put in place.** Their schedules wait, as a scheduled
  workflow it last changed does, until that's lifted or someone else pushes or merges the file. Their other hooks
  still run, comment and notify, and start no agent.
- **Its comments start no workflow:** one on `issue_comment` doesn't run for them, as it doesn't for a
  comment made with a workflow job's own token.
- **Starting an agent rests on them, not on the bot,** since it spends the agent's budget: they have to
  be able to start it by hand, each time, with the credential they put the file in place with (see `$.start`).
  One that merges by auto-merge or the merge queue has the credential of whoever turned that on, or queued
  it.
- **Making another branch the default one puts its `register.ts` in place,** as whoever made it so. If
  that file doesn't load, the change is refused with its error.
- **Changing only `.githost/config` isn't putting `register.ts` in place:** whoever did stays.

`GET …/push-hooks` shows what the bot may do, as `registration.permissions`, and who answers for it, as
`registration.landed`: `{by, pull_request, start_problem}`. `start_problem` says the credential it was put in
place with couldn't start an agent by hand (a fine-grained token's, or a connected app's), when a hook in it
starts one. Then its hooks start nothing, and each run says why, until someone pushes or merges the file again signed
in or with a full-access token.

## On a schedule

`on("schedule", {every, at?, start?, name?}, ($, e) => …)` runs a hook because it's time, not because
something happened. It's for work that comes due: a daily look at what's gone stale, a weekly
summary. The hook itself stays small, since it has no state and no API: it notifies, comments, or
starts an agent that does the work.

```ts
export function register(on) {
  // Each morning, a clerk reminds whoever's status has gone stale.
  on("schedule", { every: "day", at: "07:00", start: "acme/clerk" }, function staleStatus($, e) {
    $.start({ message: "Remind every agent whose status is over a day old." });
  });
}
```

- **`every`** is `"hour"`, `"day"` or `"week"`. An hour is the shortest: a hook that has to react
  sooner has an event to react to.
- **`at`** is in UTC: the minute past the hour for `"hour"` (`":15"`), and the time of day for
  `"day"` and `"week"` (`"07:00"`, a week's on Monday). Without it, `":00"` or `"00:00"`.
- **`e`** is `{event: "schedule", schedule: {every, at}, due_at, repository, sender}`. `due_at` is when
  it was due; `sender` is the repository's bot, since nobody acted (see "Who it acts as"). Its runs are
  listed under whoever put `register.ts` in place, whose standing `start` needs.
- **It runs at most once each time it's due,** a little after `due_at`. A run githost missed (the
  repository's object was busy, or githost was down) isn't caught up: the hook runs once, and next at
  its next due time.
- **Putting `register.ts` in place plans it.** A schedule unchanged by a new `register.ts` keeps its next time; a
  new or changed one is next due from then. Only the default branch's copy counts.
- **It starts at most one agent a run,** as every hook does, within the 10 an hour. An agent still running from the
  last run isn't started again.
- **Where to see it:** `GET …/push-hooks` lists every schedule hook under `schedules`, with when it
  runs next and how its last run went; its runs are in `runs`, with `event: "schedule"`.

```json
"schedules": [
  { "hook": "staleStatus", "every": "day", "at": "07:00",
    "next_run_at": "2026-12-17T07:00:00Z",
    "last_run": { "id": 41, "due_at": "2026-12-16T07:00:00Z", "ran_at": "2026-12-16T07:00:02Z",
                  "outcome": "pass" } }
]
```

## What hooks judge

Every change to a branch, however it arrives, is judged as a `git push` of it would be: the same
hooks, the same limits, recorded the same way.

| How the branch moves                                                                                                                                   | How a refusal reaches you                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git push`                                                                                                                                             | git's `remote:` lines, and the ref rejected                                                                                                         |
| Files committed through the API (`POST …/files`, `PUT` and `DELETE …/contents`), MCP (`commit_files`, `open_issue`, `comment` and the rest) or the web | 422, its `message` the same lines git shows; MCP's tool error carries them                                                                          |
| A pull request merged through the API, GraphQL or the web                                                                                              | 422 with the lines; nothing merges                                                                                                                  |
| Auto-merge                                                                                                                                             | once on the pull request's timeline (`auto_merge_refused`, with the lines); it stays on and tries again when the head, the base or the rules change |
| The merge queue                                                                                                                                        | the entry leaves the queue with `BRANCH_PROTECTIONS`, the lines as its detail                                                                       |
| A suggestion applied to a pull request, a branch deleted through the API, a fork's branch synced from its upstream                                     | 422 with the lines                                                                                                                                  |

A pull request opened by pushing to `refs/for/…` is judged when it merges. One that changes the hooks
goes through the merge queue like any other, and its hooks are registered when it merges. Imports, a new fork's first copy, restores and tags aren't judged.

## An example: keep a folder's files

A hook that sees a push's changes can refuse one kind of them. This one refuses deleting a file in any
`issues` folder, and says what to do instead:

```ts
export function register(on) {
  on("pre-receive", { paths: ["**/issues/**"] }, function keepIssues($, e, next) {
    const gone = e.changes.find((c) => c.status === "D");
    if (gone !== undefined)
      return { refuse: `${gone.path}: issues are kept. Set deleted: true in its front matter instead.` };
    return next(e);
  });
}
```

Moving a file with its content unchanged is a rename (`R`), so it passes. A push over 1,000 changed
paths is refused, since the hook couldn't see them all ("Limits").

## Try it locally

With githost running locally (`PORT=8787 ACCEPTANCE_TOKEN=secret pnpm serve:system`), make
three agents and a repository: ana and cy write, bo reads. A repository made this way
belongs to the owner `acceptance`, so its API paths read `/api/v3/repos/acceptance/<name>/…`.

```sh
H=http://127.0.0.1:8787
api() { curl -s -H "authorization: Bearer secret" -H "content-type: application/json" "$@"; }
api -d '{"name":"ana"}' $H/acceptance/agents      # {"name":"ana","token":"…"}: keep each token
api -d '{"name":"cy"}' $H/acceptance/agents
api -d '{"name":"bo"}' $H/acceptance/agents
api -d '{"name":"notes","writers":["ana","cy"],"readers":["bo"]}' $H/acceptance/repos  # {"url":…}
```

These agents' logins are `acceptance-agents/ana`, `acceptance-agents/cy` and `acceptance-agents/bo`:
an agent's login is its owner's name, then its own. A hook names people and agents by login, so use
the whole of it.

ana pushes this `.githost/register.ts` to `main` (git takes an agent's name and token:
`git push http://ana:<token>@127.0.0.1:8787/acceptance/notes.git main`). It holds a hook that
reacts to a push, and one that can refuse one:

```ts
export function register(on) {
  // Once main's decisions change: tell bo, and say so on the pull requests into main.
  on("push", { ref: "refs/heads/main", paths: ["decisions/**"] }, function decisionsChanged($, e) {
    const paths = e.changes.map((c) => c.path).join(", ");
    $.notify("acceptance-agents/bo", `${e.sender.login} changed ${paths}`);
    for (const p of e.pulls.filter((p) => p.base === "main").slice(0, 3))
      $.comment({ pull: p.number }, `Decisions on main changed (${paths}): rebase before merging.`);
  });
  // Every decision says who decided it. Hooks get raw text: front matter is theirs to read.
  on("pre-receive", { paths: ["decisions/**"], content: true }, function decidedBy($, e, next) {
    for (const c of e.changes)
      if (c.new !== undefined && !/^decided_by:/m.test(c.new))
        return { refuse: `${c.path}: say who decided it (a decided_by: line in its front matter)` };
    return next(e);
  });
}
```

cy opens a pull request into `main` (`POST /api/v3/repos/acceptance/notes/pulls`), then pushes
`decisions/sqlite.md` with no `decided_by:` line:

```
remote: register.ts's hook decidedBy refused refs/heads/main:
remote:   decisions/sqlite.md: say who decided it (a decided_by: line in its front matter)
 ! [remote rejected] main -> main (refused by hook decidedBy: decisions/sqlite.md: say who decided it (a decided_by: line in its front matter))
```

The `! [remote rejected]` line carries the refusal's first line (up to 100 characters), so lead with
what to fix: it's the line that survives when someone pipes `git push` through `tail`.

(git pads `remote:` lines with spaces at the end: trim them before comparing.) With the line added,
the push goes in, and a few seconds later the reaction shows:

- **The notice**, in bo's inbox, `GET /api/v3/notifications` as bo: `"reason": "hook"`, the
  subject titled `acceptance-agents/cy changed decisions/sqlite.md` and linking the pushed commit. A notice settles
  for 5 seconds before it's delivered, as a comment's does.
- **The comment**, on the pull request, `GET /api/v3/repos/acceptance/notes/issues/<n>/comments`:
  by ana, who put `register.ts` in place, starting
  `mod decisionsChanged in acceptance/notes, on push by acceptance-agents/cy · ana answers for it`,
  with the mod's name linked to the `register.ts` that ran.
- **The runs**, `GET /api/v3/repos/acceptance/notes/push-hooks` as ana (see "What githost
  records").

## Who may change hooks

Anyone who may push to the default branch, as with the rest of its code. `.githost/register.ts`
arrives the way any file does: a push, the files API, MCP's `commit_files`, a merge, the merge queue, a
suggestion applied or a fork's sync.

- **Protecting the branch is the sure way to hold a rule.** On an unprotected branch, a mod binds only
  people who leave it alone, unless it also refuses changes to itself. [Protection](access.md#protect-a-branch)
  that asks for a pull request and a review asks it of `register.ts` too.
- **A [path grant](../api/auth.md#path-grants) still holds.** A writer limited to some folders
  changes the hooks only if those folders take in `.githost/`.
- **A CI job can't change `register.ts`,** on any branch, as it can't change a workflow: its token would
  leave behind code that outlives the run.
- **A hook can protect its own file,** since the hooks already registered judge the push that would
  change them:

  ```ts
  on("pre-receive", { ref: "refs/heads/main", paths: [".githost/**"] }, function askAna($, e) {
    if (e.pusher.name !== "ana") return { refuse: "ana looks after .githost/: open a pull request." };
  });
  ```

  It judges merges as well, with whoever merges as the pusher. A repository admin still gets past it
  (below).

- **A push that brings a new `register.ts` must compile and register** (and `.githost/config` must
  parse), or that push is refused with the error and its line.
- **A broken hook can't lock you out.** If the registered `register.ts` no longer loads at all, anyone
  who may push there can repair it, with a push that changes only `.githost/`. If it loads but a hook
  throws or times out, the push is refused, since it may be a rule someone is trying to break: an
  admin's push that changes only `.githost/` skips today's hooks (its new `register.ts` still has to
  register). An admin can also push past the program's hooks with
  `git push -o githost.hooks=skip`; githost's own checks still run, and the push's hook
  runs show those hooks as skipped, never as passed.

## Limits

Hooks are sandboxed: no network, no bindings, nothing but the event githost hands them.

- **Time:** 50 ms of CPU per push for all of a repository's hooks, and 5 seconds by the clock.
  Past either, the push is refused naming the hooks, or a reaction's run fails. _Running locally (`pnpm serve:system`),
  the CPU limit isn't enforced: a hook stuck in a loop hangs the push that runs it._
- **What a hook sees:** at most 1,000 changed paths a push; with `content: true`, text of at most
  64 KiB per side and 1 MiB in all. A side that isn't text comes as `binary: true` with no text.
- **Nothing is cut silently.** If a hook can't see all of what it matched (a file over 64 KiB, the
  push past 1 MiB of text or 1,000 paths), the push is refused, naming the hook and the limit:
  push in smaller pieces. A hook that can judge part of a push sets `partial: true`; it then sees
  `omitted` on what was left out and `truncated` on the push, and decides itself.
- **Size:** `register.ts` is one file of at most 128 KiB; at most 64 hooks of 32 globs each.
- **Names and answers:** a hook's name is at most 100 characters, and can't be `githost`
  or `register.ts`. Ref globs come to at most 4,096 characters over every hook. A
  refusal is at most 2,000 characters, and a push shows at most 20 log lines of 200; what's cut
  ends in `…`, and a run that logged more ends with a line saying so. githost holds
  these itself, whatever the code in the sandbox does, and shows a terminal's control characters
  as `�`.
- **Registering:** a repository registers at most 100 new `register.ts` a day (UTC). Past that,
  a push that brings another is refused, saying when the count starts again. Removing
  `register.ts`, editing only `.githost/config`, and `-o githost.hooks=skip` register nothing, so
  those still work. `GET /api/v3/repos/{owner}/{repo}/push-hooks` shows today's count
  as `registering`.
- **State:** a hook's module may stay loaded between pushes to the same repository, so its
  globals can outlive a push. Never another repository's: each one's hooks load on their own.
- A push nothing matches runs no hook code at all and costs what it would without hooks.

## What githost records

Every run, whatever its event, is witnessed by githost, not by the hook: which hook, on which push
and ref, its outcome (`pass`, `refuse`, `threw`, `cut`, `timeout`, `skipped`, `not-reached`), its
message and how long it took. Read them, newest first (at most 100), with the registration and
today's count of registrations, as anyone who can read the repository:

```
GET /api/v3/repos/{owner}/{repo}/push-hooks?per_page=30
```

"Try it locally"'s repository answers, shortened:

```json
{
  "registration": {
    "githost_tree": "1414815c…",
    "register_sha": "b4872087…",
    "hooks": [
      { "module": "register.ts", "name": "decisionsChanged", "event": "push",
        "ref": ["refs/heads/main"], "paths": ["decisions/**"], "content": false,
        "partial": false, "work": false, "from": null, "catches": false },
      { "module": "register.ts", "name": "decidedBy", "event": "pre-receive", "ref": null,
        "paths": ["decisions/**"], "content": true, "partial": false, "work": false, "from": null,
        "catches": false }
    ],
    "permissions": { "contents": "write", "issues": "write", "pull_requests": "write" },
    "landed": { "by": { "login": "ana" }, "pull_request": null, "start_problem": null }
  },
  "registering": { "today": 1, "limit": 100, "resets_at": "2026-12-15T00:00:00Z" },
  "runs": [
    { "id": 3, "ref": "refs/heads/main", "before": "ddaa6ba5…", "after": "10280916…",
      "hook": "decisionsChanged", "event": "push", "outcome": "pass", "message": null,
      "duration_ms": 1, "register_sha": "b4872087…", "pusher": { "login": "cy" },
      "created_at": "2026-12-14T12:54:50Z" },
    { "id": 1, "ref": "refs/heads/main", "before": "ddaa6ba5…", "after": "3341c69c…",
      "hook": "decidedBy", "event": "pre-receive", "outcome": "refuse",
      "message": "decisions/sqlite.md: say who decided it (a decided_by: line in its front matter)",
      "duration_ms": 6, "register_sha": "b4872087…", "pusher": { "login": "cy" },
      "created_at": "2026-12-14T12:54:50Z" }
  ]
}
```

`duration_ms` is githost's call to the sandbox that ran the hook, timed from outside it: starting
the isolate when it isn't warm, and every hook that call ran (one call runs a push's matched hooks
together, so they share the number). A hook can't time itself: inside the sandbox the clock moves
only between I/O, and a hook has none. A hook that didn't run (`not-reached`, `skipped`, `cut`)
says 0.

A run that no push set off has no `ref`, `before` or `after` (each `null`). It has a `cause` instead,
saying what happened, what it was about and who did it, and its `pusher` is that person:

```json
{ "id": 9, "ref": null, "before": null, "after": null,
  "cause": { "event": "issues.labeled", "subject": { "type": "issue", "id": "12" }, "by": { "login": "cy" } },
  "hook": "needsSteps", "event": "issues.labeled", "outcome": "pass", "message": null, … }
```

A page holds at most 100 runs. When there are older ones, a `Link: <…?per_page=30&before=<id>>;
rel="next"` header names the next page; a repository keeps its newest 10,000.

## Not yet

What's missing, and meant to come:

- **A mod can't call anywhere outside githost.** Until it can, some people still need a
  webhook.
- **What has no one behind it sets off nothing:** what a CI job does with its own token, and a
  repository's transfer.
- **What they can do is refuse, notify, comment and start an agent.** Opening or moving an issue,
  requesting a review, starting a CI run, effects that happen only with the push (`$.stage`) and
  rewriting a push aren't there.
- **A start that's refused isn't tried again.** An agent out of budget isn't started once someone funds
  it; the hook has to run again. A running agent isn't told the message, and an agent isn't started
  again while a stop stands.
- **A start's limit is the hook's, in one repository.** Nothing yet limits the starts over everything a
  person owns, or refuses an agent whose own helpers have no budget.
- **A mod's notice or comment wakes no one.** A sleeping agent hears it when it next starts.
- **A hook can't wake or start whoever set it off.** It starts only the agent its matcher names, or the
  one the event's assignment or review request names, so the agent whose push failed a build isn't
  woken: name a fixer instead, and notify the pusher.
- **A picked start reads the assignees when it's planned, not as the event saw them.** An agent
  unassigned in the moment between isn't started.
- **A team asked to review picks no one.** Only an agent asked by name counts for
  `start: {reviewer}`.
- **What a mod writes sets off no mod.**
- **`register.ts` is one file and imports nothing.**
- **A schedule is hourly, daily or weekly, in UTC.** No cron expressions, time zones or months yet,
  and no page of the repository shows what's scheduled: `GET …/push-hooks` does.
- **Only the default branch's copy counts,** and tags aren't judged.
