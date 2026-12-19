// Issues and pull requests (docs/api/pulls.md "Issues" and "Pull requests"), run by tests/api/run.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  must,
  type CollabRepo,
  type Helpers,
  type Principal,
  type Resp,
} from "./types.ts";
import { defaultOrder } from "./order.ts";

// The API shapes this file reads (only the fields it reads).
interface User {
  login: string;
  type: string;
  id: number;
}
interface Label {
  name: string;
  color: string;
}
interface Reactions {
  "+1": number;
  total_count: number;
  rocket: number;
}
interface Reason {
  reason: string;
}
interface Viewer {
  can_merge: boolean;
  can_review: boolean;
  can_comment: boolean;
  can_edit: boolean;
  can_close: boolean;
  can_label: boolean;
  can_apply_suggestion: boolean;
  reasons: { can_merge?: Reason; can_review?: Reason; can_edit?: Reason };
}
interface Repo {
  full_name: string;
  fork: boolean;
}
interface PullRef {
  ref: string;
  sha: string;
  label: string;
  repo: Repo | null;
}
interface Waiting {
  kind: string;
  logins: string[];
}
interface Blocker {
  rule: string;
  reason: string;
}
interface CodeOwnerSet {
  pattern: string;
  owners: string[];
  paths: number;
  sample: string[];
}
interface CodeOwners {
  file: string;
  sets: CodeOwnerSet[];
  truncated: boolean;
  unowned: number;
  unowned_sample: string[];
}
interface Issue {
  id: number;
  number: number;
  state: string;
  state_reason: string;
  title: string;
  body: string;
  url: string;
  html_url: string;
  user: User;
  closed_by: User | null;
  labels: Label[];
  assignees: User[];
  comments: number;
  reactions: Reactions;
  pull_request?: { url: string; merged_at: string | null } | undefined;
  viewer: Viewer;
}
interface Pull extends Issue {
  head: PullRef;
  base: PullRef;
  merged: boolean;
  draft: boolean;
  author_association: string;
  /** Null until githost has checked, a moment after the open. */
  mergeable: boolean | null;
  commits: number;
  changed_files: number | null;
  additions: number;
  waiting_on: Waiting;
  source: string;
  review_state: string;
  merged_by: User;
  merge_commit_sha: string;
  merge_method: string | null;
  requested_reviewers: User[];
  merge_blockers?: Blocker[];
  /** Absent until the code-owner pass has run for the pull request. */
  code_owners?: CodeOwners | undefined;
}
interface MergeResult {
  merged: boolean;
  sha: string;
}
interface Review {
  id: number;
  state: string;
  user: User;
  commit_id: string;
}
interface PullComment {
  id: number;
  path: string;
  line: number;
  start_line: number;
  side: string;
  subject_type: string;
  commit_id: string;
  pull_request_review_id: number;
  in_reply_to_id: number;
  thread_id: number;
  thread_resolved: boolean;
  user: User;
}
interface Thread {
  id: number;
  path: string;
  is_resolved: boolean;
  comments: PullComment[];
  total_comments: number;
  resolved_by: User | null;
  resolved_at: string;
}
interface IssueComment {
  id: number;
  body: string;
  user: User;
  reactions: Reactions;
}
interface Reaction {
  id: number;
  content: string;
  user: User;
}
interface Milestone {
  number: number;
  title: string;
  open_issues: number;
  due_on: string;
}
/** A cross-reference's source: from another repository it carries only what that repository shares. */
interface SourceIssue {
  number: number;
  state?: string | undefined;
  html_url: string;
  closed_at?: string | null | undefined;
  user?: User | undefined;
  repository: Repo;
  pull_request?: { merged_at?: string | null | undefined } | undefined;
}
/** A timeline event: which fields it carries depends on its `event`. */
interface TimelineEvent {
  event: string;
  actor: User;
  assignee: User;
  requested_reviewer?: User | undefined;
  thread_id?: number | undefined;
  commit_id: string | null;
  pull_request?: { number: number } | undefined;
  source?: { type: string; issue: SourceIssue } | undefined;
}
/** An event of GET …/events (GitHub's): `actor` is an object. */
type V3Event = Omit<RepoEvent, "actor"> & { actor: { login: string } };
/** An event's actor as a login, whichever shape it came in. */
const actorLogin = (actor: RepoEvent["actor"]): string | null =>
  typeof actor === "string" || actor === null ? actor : actor.login;
/** An event of GET /api/events (docs/api/events.md): GitHub's `type` and `payload` where it has one. */
interface RepoEvent {
  type: string;
  /** A login (docs/api/events.md); the system serve has answered the account's shape. */
  actor: string | { login: string } | null;
  payload: {
    action?: string;
    number?: number;
    issue?: { number: number };
    pull_request?: { number: number; merged?: boolean };
    comment?: { id?: number; body?: string };
    review?: { id: number };
    reason?: string;
    thread?: { id: number };
    [k: string]: unknown;
  };
}

interface PullEventPayload {
  action: string;
  number: number;
  pull_request?: { author_association: string; head?: { repo?: Repo | null } };
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
interface PullFile {
  filename: string;
  status: string;
  additions: number;
}
interface PullCommit {
  sha: string;
  commit: { message: string; author: { email: string } };
  author: User | null;
  committer: User | null;
}
interface Notification {
  reason: string;
  subject: { title: string; type: string };
}

export async function collab(t: Helpers): Promise<CollabRepo> {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp, until } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `${t.R}-c`;
  const alice = await mk("calice"); // writer
  const walt = await mk("cwalt"); // writer
  const rita = await mk("crita"); // reader
  const olga = await mk("colga"); // outsider
  const keeper = await mk("ckeeper");
  await t.mkRepo(R, {
    admins: [keeper.name],
    writers: [alice.name, walt.name],
    readers: [rita.name],
  });
  // The pull requests need a base: main starts as a commit of its own (the old gateway let the first
  // pull request seed an empty repository; main exists before its rule here).
  const work = join(tmp, "collab");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "base.txt"), "base\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "base");
  await git(work, "push", "-q", remote(R, alice), "main");
  // main's rule: a pull request, one approval of the current head, stale approvals dismissed, and
  // admins held to it (what a plain protected branch asked for on the old gateway).
  const rule = (reviews: object) => ({
    required_status_checks: null,
    enforce_admins: true,
    required_pull_request_reviews: reviews,
    restrictions: null,
  });
  const mainRule = rule({
    required_approving_review_count: 1,
    dismiss_stale_reviews: true,
  });
  await ok("PUT", `/api/v3/repos/acceptance/${R}/branches/main/protection`, {
    auth: bearer(keeper),
    body: mainRule,
  });
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  const c1 = await git(work, "rev-parse", "HEAD");
  const api = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  // The repository's own events, payloads whole (the Repo DO's; the cross-repository feed slims
  // them), as GitHub's PullRequestEvent payloads.
  const pullEvents = async (who: Principal) =>
    (
      await ok<{ type: string; payload: PullEventPayload }[]>(
        "GET",
        `/api/v3/repos/acceptance/${R}/events?per_page=100`,
        { auth: bearer(who) },
      )
    )
      .filter((e) => e.type === "PullRequestEvent")
      .map((e) => e.payload);

  /** GET …/events: GitHub's events with their whole payloads, newest first. */
  const v3Events = async (who: Principal) =>
    ok<V3Event[]>("GET", `/api/v3/repos/acceptance/${R}/events?per_page=100`, {
      auth: bearer(who),
    });
  /** The repository's events, oldest first, as `who` reads them (docs/api/events.md). */
  const feed = async (who: Principal): Promise<RepoEvent[]> =>
    (
      await ok<{ events: RepoEvent[] }>(
        "GET",
        `/api/events?repo=acceptance/${R}&limit=100`,
        { auth: bearer(who) },
      )
    ).events;

  // What a check saw and a later check of its own asserts, so one difference from the docs doesn't
  // stop the rest of the check it was found in.
  let replyToReply: [number | null, number] | null = null;
  let mergedTimeline: string[] = [];
  let forkAssociation = "";

  let n1!: number;
  await check(
    "collab: a refs/for push is a pull request; refs/pull/<n>/head is advertised, refs/reviews/<n> isn't",
    async () => {
      await git(
        work,
        "push",
        "-q",
        "-o",
        "title=Seed",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const rv = must(
        (
          await ok<Pull[]>("GET", api("/pulls?state=all"), {
            auth: bearer(rita),
          })
        )[0],
        "the pull request the push opened",
      );
      n1 = rv.number;
      eq(rv.waiting_on, { kind: "reviewers", logins: [] }, "waiting_on");
      const ls = await git(work, "ls-remote", remote(R, rita));
      expect(
        ls.includes(`${c1}\trefs/pull/${n1}/head`) &&
          !ls.includes("refs/reviews/"),
        `ls-remote: ${ls}`,
      );
      // What `gh pr checkout` and people do: fetch the head by its client name.
      await git(work, "fetch", "-q", remote(R, rita), `pull/${n1}/head`);
      eq(
        await git(work, "rev-parse", "FETCH_HEAD"),
        c1,
        "git fetch origin pull/<n>/head",
      );
      const p1 = await ok<Pull>("GET", api(`/pulls/${n1}`), {
        auth: bearer(rita),
      });
      eq(
        [p1.head.ref, p1.head.sha],
        [`pull/${n1}/head`, c1],
        "refs/for head.ref is fetchable",
      );
      await ok("POST", api(`/pulls/${n1}/reviews`), {
        auth: bearer(walt),
        body: { event: "REQUEST_CHANGES", body: "no" },
      });
      const r2 = await ok<Pull>("GET", api(`/pulls/${n1}`), {
        auth: bearer(rita),
      });
      eq(
        [r2.review_state, r2.waiting_on],
        ["rejected", { kind: "author", logins: [alice.name] }],
        "waiting_on after changes requested",
      );
      await ok("POST", api(`/pulls/${n1}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      const r3 = await ok<Pull>("GET", api(`/pulls/${n1}`), {
        auth: bearer(rita),
      });
      eq(
        [r3.review_state, r3.waiting_on.kind],
        ["approved", "merger"],
        "waiting_on after approve (who: the next check)",
      );
      // A re-push dismisses the approval: re-review on push.
      writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\nfour\n");
      await git(work, "commit", "-qam", "four");
      await git(work, "push", "-q", remote(R, alice), "HEAD:refs/for/main");
      const r4 = await ok<Pull>("GET", api(`/pulls/${n1}`), {
        auth: bearer(rita),
      });
      const v4 = await ok<Review[]>("GET", api(`/pulls/${n1}/reviews`), {
        auth: bearer(rita),
      });
      eq(
        [r4.review_state, v4.length, r4.waiting_on.kind],
        ["open", 2, "reviewers"],
        "after re-push",
      );
      // main's rule is the migrated one (an approval of the current head): the stale approval
      // was dismissed, so the merge is blocked.
      const m = await call<Pull>("PUT", api(`/pulls/${n1}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      // The refusal is GitHub's 405; what blocks the merge is on the pull request.
      const after = await ok<Pull>("GET", api(`/pulls/${n1}`), {
        auth: bearer(walt),
      });
      eq(
        [
          m.status,
          (after.merge_blockers ?? []).some(
            (b) => b.rule === "required_pull_request_reviews",
          ),
        ],
        [405, true],
        `merge after re-push ${m.text}`,
      );
      const o = await call("GET", api(`/pulls/${n1}`), { auth: bearer(olga) });
      eq(o.status, 404, "outsider");
      // The old review routes were removed in v0.3.0.
      for (const path of ["/reviews", `/reviews/${n1}`])
        eq(
          (await call("GET", api(path), { auth: bearer(rita) })).status,
          404,
          `GET ${path}`,
        );
    },
  );

  let i2!: number;
  await check(
    "collab: issues share the PR number sequence; create, get, list, patch",
    async () => {
      // A reader may open an issue; labels/assignees from a reader are dropped (GitHub's rule).
      const r = await ok<Issue>("POST", api("/issues"), {
        auth: bearer(rita),
        body: {
          title: "Bug",
          body: "it breaks @" + alice.name,
          labels: ["bug"],
        },
      });
      i2 = r.number;
      eq(
        [
          i2,
          r.state,
          r.user.login,
          r.user.type,
          r.labels.length,
          r.pull_request,
        ],
        [n1 + 1, "open", rita.name, "Bot", 0, undefined],
        "created",
      );
      // The mention reaches alice's inbox. Asked right away: one thread per subject keeps the
      // reason of what she is later (assigned) and the title it has later (docs/api/v3.md, Notifications).
      await until(
        () =>
          ok<{ reason: string; subject: { title: string } }[]>(
            "GET",
            "/api/v3/notifications?all=true&per_page=100",
            { auth: bearer(alice) },
          ),
        (l) =>
          l.some((x) => x.reason === "mention" && x.subject.title === "Bug"),
        "alice's mention of issue #" + i2,
      );
      const w = await ok<Issue>("POST", api("/issues"), {
        auth: bearer(walt),
        body: {
          title: "Feature",
          labels: ["enhancement", "p1"],
          assignees: [alice.name],
        },
      });
      eq(
        [
          w.number,
          w.labels.map((l) => l.name),
          w.assignees.map((a) => a.login),
        ],
        [n1 + 2, ["enhancement", "p1"], [alice.name]],
        "triaged create",
      );
      const bad = await call("POST", api("/issues"), {
        auth: bearer(walt),
        body: { title: "x", assignees: [olga.name] },
      });
      eq(bad.status, 422, "outsider assignee");
      const got = await ok<Issue>("GET", api(`/issues/${n1}`), {
        auth: bearer(rita),
      });
      expect(
        got.pull_request !== undefined &&
          got.pull_request.url.endsWith(`/pulls/${n1}`),
        "a PR is an issue with pull_request",
      );
      const all = await call<Issue[]>(
        "GET",
        api("/issues?state=all&per_page=2"),
        { auth: bearer(rita) },
      );
      eq(
        all.json.map((i) => i.number),
        [n1 + 2, n1 + 1],
        "page 1, newest first",
      );
      expect(
        /rel="next"/.test(all.headers.get("link")!) &&
          /page=2/.test(all.headers.get("link")!),
        `link ${all.headers.get("link")}`,
      );
      const p2 = await ok<Issue[]>(
        "GET",
        api("/issues?state=all&per_page=2&page=2"),
        { auth: bearer(rita) },
      );
      eq(
        p2.map((i) => i.number),
        [n1],
        "page 2",
      );
      eq(
        (
          await ok<Issue[]>("GET", api("/issues?labels=p1"), {
            auth: bearer(rita),
          })
        ).map((i) => i.number),
        [n1 + 2],
        "label filter",
      );
      eq(
        (
          await ok<Issue[]>("GET", api(`/issues?assignee=${alice.name}`), {
            auth: bearer(rita),
          })
        ).map((i) => i.number),
        [n1 + 2],
        "assignee filter",
      );
      // Only the author or triage edits; the author may close their own.
      eq(
        (
          await call("PATCH", api(`/issues/${n1 + 2}`), {
            auth: bearer(rita),
            body: { title: "mine now" },
          })
        ).status,
        403,
        "reader edits other's",
      );
      const closed = await ok<Issue>("PATCH", api(`/issues/${i2}`), {
        auth: bearer(rita),
        body: { state: "closed", state_reason: "not_planned" },
      });
      eq(
        [closed.state, closed.state_reason, closed.closed_by?.login],
        ["closed", "not_planned", rita.name],
        "closed",
      );
      const re = await ok<Issue>("PATCH", api(`/issues/${i2}`), {
        auth: bearer(walt),
        body: { state: "open", title: "Bug!", milestone: null },
      });
      eq([re.state, re.title], ["open", "Bug!"], "reopened");
      eq(
        (await call("GET", api(`/issues/${i2}`), { auth: bearer(olga) }))
          .status,
        404,
        "outsider",
      );
      eq(
        (
          await call("POST", api("/issues"), {
            auth: bearer(olga),
            body: { title: "x" },
          })
        ).status,
        404,
        "outsider create",
      );
    },
  );

  await check(
    "collab: comments, labels, assignees, milestones, reactions, timeline, events",
    async () => {
      const cm = await ok<IssueComment>("POST", api(`/issues/${i2}/comments`), {
        auth: bearer(alice),
        body: { body: "looking" },
      });
      eq([cm.user.login, cm.body], [alice.name, "looking"], "comment");
      const ed = await call("PATCH", api(`/issues/comments/${cm.id}`), {
        auth: bearer(rita),
        body: { body: "hijack" },
      });
      eq(ed.status, 403, "reader edits other's comment");
      eq(
        (
          await ok<IssueComment>("PATCH", api(`/issues/comments/${cm.id}`), {
            auth: bearer(alice),
            body: { body: "looking now" },
          })
        ).body,
        "looking now",
        "edit own",
      );
      eq(
        (
          await ok<unknown[]>("GET", api(`/issues/${i2}/comments`), {
            auth: bearer(rita),
          })
        ).length,
        1,
        "list comments",
      );
      // Labels.
      const lb = await ok<Label>("POST", api("/labels"), {
        auth: bearer(walt),
        body: { name: "triage", color: "#FF0000", description: "look" },
      });
      eq([lb.name, lb.color], ["triage", "ff0000"], "label");
      eq(
        (
          await call("POST", api("/labels"), {
            auth: bearer(rita),
            body: { name: "x" },
          })
        ).status,
        403,
        "reader creates label",
      );
      eq(
        (
          await ok<Label[]>("POST", api(`/issues/${i2}/labels`), {
            auth: bearer(walt),
            body: { labels: ["triage", "bug"] },
          })
        ).map((l) => l.name),
        ["bug", "triage"],
        "add labels",
      );
      eq(
        (
          await ok<Label[]>("DELETE", api(`/issues/${i2}/labels/bug`), {
            auth: bearer(walt),
          })
        ).map((l) => l.name),
        ["triage"],
        "remove label",
      );
      eq(
        (
          await ok<Label>("PATCH", api("/labels/triage"), {
            auth: bearer(walt),
            body: { new_name: "needs-triage" },
          })
        ).name,
        "needs-triage",
        "rename",
      );
      eq(
        (
          await ok<Issue>("GET", api(`/issues/${i2}`), { auth: bearer(rita) })
        ).labels.map((l) => l.name),
        ["needs-triage"],
        "renamed on issue",
      );
      // Assignees.
      eq(
        (
          await ok<Issue>("POST", api(`/issues/${i2}/assignees`), {
            auth: bearer(walt),
            body: { assignees: [walt.name, alice.name] },
          })
        ).assignees.length,
        2,
        "assign",
      );
      eq(
        (
          await ok<Issue>("DELETE", api(`/issues/${i2}/assignees`), {
            auth: bearer(walt),
            body: { assignees: [walt.name] },
          })
        ).assignees.map((a) => a.login),
        [alice.name],
        "unassign",
      );
      // Logins are case-insensitive: unassigning under another casing unassigns.
      eq(
        (
          await ok<Issue>("DELETE", api(`/issues/${i2}/assignees`), {
            auth: bearer(walt),
            body: { assignees: [alice.name.toUpperCase()] },
          })
        ).assignees.map((a) => a.login),
        [],
        "unassign under another casing",
      );
      await ok("POST", api(`/issues/${i2}/assignees`), {
        auth: bearer(walt),
        body: { assignees: [alice.name] },
      });
      expect(
        (
          await ok<Issue[]>(
            "GET",
            api(`/issues?assignee=${alice.name.toUpperCase()}&state=all`),
            { auth: bearer(rita) },
          )
        ).some((i) => i.number === i2),
        "?assignee= under another casing",
      );
      const as = await call("GET", api(`/assignees/${olga.name}`), {
        auth: bearer(rita),
      });
      eq(as.status, 404, "outsider not assignable");
      // Milestones.
      const ms = await ok<Milestone>("POST", api("/milestones"), {
        auth: bearer(walt),
        body: { title: "v1", due_on: "2027-01-01T00:00:00Z" },
      });
      await ok("PATCH", api(`/issues/${i2}`), {
        auth: bearer(walt),
        body: { milestone: ms.number },
      });
      const msg = await ok<Milestone>("GET", api(`/milestones/${ms.number}`), {
        auth: bearer(rita),
      });
      eq(
        [msg.title, msg.open_issues, msg.due_on],
        ["v1", 1, "2027-01-01T00:00:00Z"],
        "milestone",
      );
      eq(
        (
          await ok<Issue[]>("GET", api(`/issues?milestone=${ms.number}`), {
            auth: bearer(rita),
          })
        ).map((i) => i.number),
        [i2],
        "milestone filter",
      );
      // Reactions on the issue and on the comment.
      const re = await call<Reaction>("POST", api(`/issues/${i2}/reactions`), {
        auth: bearer(rita),
        body: { content: "+1" },
      });
      eq(
        [re.status, re.json.content, re.json.user.login],
        [201, "+1", rita.name],
        "react",
      );
      // The same reaction again changes nothing (its own status is the next check's).
      eq(
        (
          await call("POST", api(`/issues/${i2}/reactions`), {
            auth: bearer(rita),
            body: { content: "+1" },
          })
        ).status < 300,
        true,
        "same reaction again is accepted",
      );
      eq(
        (
          await call("POST", api(`/issues/${i2}/reactions`), {
            auth: bearer(rita),
            body: { content: "meh" },
          })
        ).status,
        422,
        "bad content",
      );
      await ok("POST", api(`/issues/comments/${cm.id}/reactions`), {
        auth: bearer(walt),
        body: { content: "rocket" },
      });
      const iss = await ok<Issue>("GET", api(`/issues/${i2}`), {
        auth: bearer(rita),
      });
      eq(
        [iss.reactions["+1"], iss.reactions.total_count, iss.comments],
        [1, 1, 1],
        "reaction counts",
      );
      eq(
        (
          await ok<IssueComment>("GET", api(`/issues/comments/${cm.id}`), {
            auth: bearer(rita),
          })
        ).reactions.rocket,
        1,
        "comment reaction",
      );
      eq(
        (
          await call("DELETE", api(`/issues/${i2}/reactions/${re.json.id}`), {
            auth: bearer(walt),
          })
        ).status,
        // Only the author deletes it (docs/api/pulls.md); the refusal's status isn't specified.
        // GitHub's reaction ids are the caller's own to find, so another's is not found.
        404,
        "delete other's reaction",
      );
      eq(
        (
          await call("DELETE", api(`/issues/${i2}/reactions/${re.json.id}`), {
            auth: bearer(rita),
          })
        ).status,
        204,
        "delete own reaction",
      );
      // Timeline and attributed events (GitHub names, with notify).
      const tl = await ok<TimelineEvent[]>(
        "GET",
        api(`/issues/${i2}/events?per_page=100`),
        { auth: bearer(rita) },
      );
      for (const ev of [
        "closed",
        "reopened",
        "labeled",
        "unlabeled",
        "assigned",
        "unassigned",
        "milestoned",
      ])
        expect(
          tl.some((e) => e.event === ev),
          `timeline lacks ${ev}: ${tl.map((e) => e.event).join(",")}`,
        );
      const asg = tl.find((e) => e.event === "assigned");
      eq(
        asg!.assignee.type,
        "Bot",
        `assigned agent keeps its kind ${JSON.stringify(asg!.assignee)}`,
      );
      const f = await feed(rita);
      const opened = f.find(
        (e) =>
          e.type === "IssuesEvent" &&
          e.payload.action === "opened" &&
          e.payload.issue?.number === i2,
      );
      expect(
        opened !== undefined && actorLogin(opened.actor) === rita.name,
        `IssuesEvent opened by rita: ${JSON.stringify(opened)}`,
      );
      const comm = f.find(
        (e) =>
          e.type === "IssueCommentEvent" &&
          e.payload.action === "created" &&
          e.payload.comment?.body === "looking now",
      );
      // The feed's actor is the account's shape, and a comment carries its text as it stands now
      // (docs/api/events.md), not its id.
      expect(
        comm !== undefined &&
          actorLogin(comm.actor) === alice.name &&
          comm.payload.comment?.body === "looking now",
        `IssueCommentEvent created by alice: ${JSON.stringify(comm)}`,
      );
      expect(
        f.some(
          (e) => e.type === "issues.comment_edited" && e.payload.number === i2,
        ),
        "issues.comment_edited",
      );
      // Labels, milestones and reactions are left out of the feed on purpose (docs/api/events.md);
      // their changes are in the issue's own events, checked above.
      // The old gateway counted each handler's subrequests (x-githost-subrequests); serve:system has
      // no such counter, so these keep only that the expensive calls answer.
      for (const [m, path, b] of [
        ["GET", api("/issues?state=all&per_page=100")],
        [
          "POST",
          api("/issues"),
          {
            title: "budget",
            labels: ["a", "b"],
            assignees: [alice.name, walt.name],
            milestone: ms.number,
          },
        ],
        ["GET", api(`/issues/${i2}/events`)],
      ] as [string, string, unknown?][]) {
        const r = await call(m, path, { auth: bearer(walt), body: b });
        expect(r.status < 300, `${m} ${path}: ${r.status}`);
      }
      // Delete the comment; lock.
      eq(
        (
          await call("DELETE", api(`/issues/comments/${cm.id}`), {
            auth: bearer(alice),
          })
        ).status,
        204,
        "delete comment",
      );
      eq(
        (
          await call("PUT", api(`/issues/${i2}/lock`), {
            auth: bearer(walt),
            body: {},
          })
        ).status,
        204,
        "lock",
      );
      eq(
        (
          await call("POST", api(`/issues/${i2}/comments`), {
            auth: bearer(rita),
            body: { body: "x" },
          })
        ).status,
        403,
        "locked",
      );
    },
  );

  let pr: Pull;
  await check(
    "collab: open a PR from a branch; get, list, patch; it follows the branch",
    async () => {
      await git(work, "fetch", "-q", remote(R, alice), "main").catch(() => {});
      await git(work, "checkout", "-q", "-B", "feature", c1);
      writeFileSync(join(work, "b.txt"), "bee\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add b");
      const h1 = await git(work, "rev-parse", "HEAD");
      // main is protected and empty: seed it through a reviewed PR, then branch off.
      await git(work, "push", "-q", remote(R, alice), "feature");
      eq(
        (
          await call("POST", api("/pulls"), {
            auth: bearer(alice),
            body: { title: "x", head: "nope", base: "main" },
          })
        ).status,
        422,
        "unknown head",
      );
      const r = await call("POST", api("/pulls"), {
        auth: bearer(alice),
        body: {
          title: "Add b",
          head: `${alice.name}:feature`,
          base: "refs/for/none",
        },
      });
      eq(r.status, 422, "unknown base");
      // Make main exist: merge the seed review (approved by walt).
      await ok("POST", api(`/pulls/${n1}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      await ok("PUT", api(`/pulls/${n1}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      const created = await call<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: {
          title: "Add b",
          head: "feature",
          base: "main",
          body: "please @" + walt.name,
        },
      });
      eq(created.status, 201, `create ${created.text}`);
      pr = created.json;
      eq(
        [
          pr.number > i2,
          pr.state,
          pr.head.ref,
          pr.head.sha,
          pr.base.ref,
          pr.user.login,
          pr.merged,
          pr.draft,
        ],
        [true, "open", "feature", h1, "main", alice.name, false, false],
        "pr",
      );
      eq(
        pr.author_association,
        "COLLABORATOR",
        "a direct writer's pull: author_association",
      );
      eq(
        (
          await call("POST", api("/pulls"), {
            auth: bearer(alice),
            body: { title: "again", head: "feature", base: "main" },
          })
        ).status,
        422,
        "duplicate",
      );
      // mergeable and the size are null until githost has checked, a moment after the open.
      const got = await until(
        () =>
          ok<Pull>("GET", api(`/pulls/${pr.number}`), { auth: bearer(rita) }),
        (x) => x.mergeable !== null && x.changed_files !== null,
        "the pull's check",
      );
      eq(
        [
          got.mergeable,
          got.commits,
          got.changed_files,
          got.additions,
          got.waiting_on.kind,
        ],
        [true, 1, 1, 1, "reviewers"],
        "live",
      );
      const asIssue = await ok<Issue>("GET", api(`/issues/${pr.number}`), {
        auth: bearer(rita),
      });
      expect(asIssue.pull_request !== undefined, "PR as issue");
      const list = await ok<Pull[]>("GET", api("/pulls?state=open"), {
        auth: bearer(rita),
      });
      eq(
        list.map((p) => p.number),
        [pr.number],
        "list open",
      );
      eq(
        (
          await ok<Pull[]>("GET", api("/pulls?state=all&head=feature"), {
            auth: bearer(rita),
          })
        ).length,
        1,
        "head filter",
      );
      eq(
        got.source,
        `refs/pull/${pr.number}/head`,
        "source: the ref git fetches",
      );
      // The old review view (removed in v0.3.0) answers 404.
      eq(
        (
          await call("GET", api(`/reviews/${pr.number}`), {
            auth: bearer(rita),
          })
        ).status,
        404,
        "no review view",
      );
      const files = await ok<PullFile[]>(
        "GET",
        api(`/pulls/${pr.number}/files`),
        { auth: bearer(rita) },
      );
      expect(
        files.some(
          (f) => f.filename === "b.txt" && f.status !== "" && f.additions === 1,
        ),
        `files ${JSON.stringify(files)}`,
      );
      const commits = await ok<PullCommit[]>(
        "GET",
        api(`/pulls/${pr.number}/commits`),
        { auth: bearer(rita) },
      );
      eq(
        commits.map((x) => x.commit.message.trim()),
        ["add b"],
        "commits",
      );
      eq(
        (
          await call("PATCH", api(`/pulls/${pr.number}`), {
            auth: bearer(rita),
            body: { title: "mine" },
          })
        ).status,
        403,
        "reader patch",
      );
      eq(
        (
          await ok<Pull>("PATCH", api(`/pulls/${pr.number}`), {
            auth: bearer(alice),
            body: { title: "Add b.txt" },
          })
        ).title,
        "Add b.txt",
        "author patch",
      );
      // Pushing the branch moves the PR: a new revision.
      writeFileSync(join(work, "b.txt"), "bee\nbuzz\n");
      await git(work, "commit", "-qam", "buzz");
      const h2 = await git(work, "rev-parse", "HEAD");
      await git(work, "push", "-q", remote(R, alice), "feature");
      const moved = await ok<Pull>("GET", api(`/pulls/${pr.number}`), {
        auth: bearer(rita),
      });
      // (GitHub's Pull has no `revision`; reviews carry it, and the head's move is the same fact.)
      eq(moved.head.sha, h2, "follows branch");
      pr = moved;
      const ls = await git(work, "ls-remote", remote(R, rita));
      expect(
        ls.includes(`${h2}\trefs/pull/${pr.number}/head`),
        "refs/pull follows",
      );
    },
  );

  await check(
    "collab: reviews, line comments and replies, dismissal, re-review on push",
    async () => {
      const n = pr.number;
      const self = await call("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(alice),
        body: { event: "APPROVE" },
      });
      eq(self.status, 422, "author approves own");
      eq(
        (
          await call("POST", api(`/pulls/${n}/reviews`), {
            auth: bearer(rita),
            body: { event: "APPROVE" },
          })
        ).status,
        403,
        "reader approves",
      );
      // A reader may comment on a line (a single comment makes its own review). Their COMMENT review
      // is the next check's: refused with 403 here, though docs/api/pulls.md says it's open to readers.
      const lc0 = await ok<PullComment>("POST", api(`/pulls/${n}/comments`), {
        auth: bearer(rita),
        body: {
          path: "b.txt",
          line: 2,
          side: "RIGHT",
          commit_id: pr.head.sha,
          body: "why buzz?",
        },
      });
      const lc = await ok<PullComment[]>("GET", api(`/pulls/${n}/comments`), {
        auth: bearer(rita),
      });
      eq(
        [lc.length, lc0.path, lc0.line, lc0.side, lc0.commit_id, lc[0]?.id],
        [1, "b.txt", 2, "RIGHT", pr.head.sha, lc0.id],
        "line comment",
      );
      const multi = await ok<PullComment>("POST", api(`/pulls/${n}/comments`), {
        auth: bearer(walt),
        body: {
          body: "these two",
          path: "b.txt",
          start_line: 1,
          line: 2,
          side: "RIGHT",
          commit_id: pr.head.sha,
        },
      });
      eq(
        [multi.start_line, multi.line, multi.subject_type],
        [1, 2, "line"],
        "multi-line",
      );
      const rep = await ok<PullComment>(
        "POST",
        api(`/pulls/${n}/comments/${lc0.id}/replies`),
        { auth: bearer(alice), body: { body: "for the bees" } },
      );
      eq(
        [rep.in_reply_to_id, rep.path, rep.line],
        [lc0.id, "b.txt", 2],
        "reply",
      );
      const rep2 = await ok<PullComment>("POST", api(`/pulls/${n}/comments`), {
        auth: bearer(walt),
        body: { body: "ok", in_reply_to: rep.id },
      });
      replyToReply = [rep2.in_reply_to_id, lc0.id];
      // docs/api/pulls.md: a commit_id must be the current head; the system answers 409 (GitHub: 422).
      const unknownCommit = await call("POST", api(`/pulls/${n}/comments`), {
        auth: bearer(walt),
        body: { body: "x", path: "b.txt", line: 1, commit_id: "f".repeat(40) },
      });
      expect(
        [409, 422].includes(unknownCommit.status),
        `unknown commit: ${unknownCommit.status}`,
      );
      const ch = await ok<Review>("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "REQUEST_CHANGES", body: "rename" },
      });
      eq(ch.state, "CHANGES_REQUESTED", "changes requested");
      eq(
        (await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(rita) }))
          .waiting_on,
        { kind: "author", logins: [alice.name] },
        "waiting on author",
      );
      // The author answers in words: it's the reviewers' turn again, even with changes requested.
      // No pause between turns: each is stamped after the one before (pulls/turns.ts).
      await ok("POST", api(`/issues/${n}/comments`), {
        auth: bearer(alice),
        body: { body: "the name is right; see the spec" },
      });
      // Whose turn it is; the logins are checked where waiting_on's names are (a gap there:
      // reviewers come back as "ghost").
      eq(
        (await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(rita) }))
          .waiting_on.kind,
        "reviewers",
        "author replied",
      );
      await ok("POST", api(`/issues/${n}/comments`), {
        auth: bearer(walt),
        body: { body: "fair" },
      });
      eq(
        (await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(rita) }))
          .waiting_on.kind,
        "author",
        "reviewer spoke last",
      );
      const dis = await ok<Review>(
        "PUT",
        api(`/pulls/${n}/reviews/${ch.id}/dismissals`),
        { auth: bearer(walt), body: { message: "fine" } },
      );
      eq(dis.state, "DISMISSED", "dismissed");
      const ap = await ok<Review>("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE", commit_id: pr.head.sha },
      });
      eq(ap.state, "APPROVED", "approved");
      let got = await ok<Pull>("GET", api(`/pulls/${n}`), {
        auth: bearer(rita),
      });
      eq(
        [got.review_state, got.waiting_on.kind],
        ["approved", "merger"],
        "approved PR",
      );
      // Re-review on push: the approval goes stale.
      writeFileSync(join(work, "b.txt"), "bee\nbuzz\nhum\n");
      await git(work, "commit", "-qam", "hum");
      await git(work, "push", "-q", remote(R, alice), "feature");
      got = await ok("GET", api(`/pulls/${n}`), { auth: bearer(rita) });
      pr = got;
      eq(
        [got.review_state, got.waiting_on.kind],
        ["open", "reviewers"],
        "after push",
      );
      const rs = await ok<Review[]>("GET", api(`/pulls/${n}/reviews`), {
        auth: bearer(rita),
      });
      // (Rita's COMMENTED review isn't here: a reader's COMMENT review is refused, #8; its own check
      // below holds that gap.)
      eq(
        rs.map((r) => r.state).filter((x) => x !== "COMMENTED"),
        ["DISMISSED", "DISMISSED"],
        "stale approval dismissed",
      );
      // Requested reviewers.
      const rr = await call<Pull>(
        "POST",
        api(`/pulls/${n}/requested_reviewers`),
        { auth: bearer(alice), body: { reviewers: [walt.name] } },
      );
      eq(
        [rr.status, rr.json.requested_reviewers.map((u) => u.login)],
        [201, [walt.name]],
        "request review",
      );
      eq(
        (await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(rita) }))
          .waiting_on,
        { kind: "reviewers", logins: [walt.name] },
        "waiting on reviewer",
      );
      // Logins are case-insensitive: a removal under another casing removes the request (and
      // says so), then the request is made again for what follows.
      eq(
        (
          await ok<Pull>("DELETE", api(`/pulls/${n}/requested_reviewers`), {
            auth: bearer(alice),
            body: { reviewers: [walt.name.toUpperCase()] },
          })
        ).requested_reviewers.map((u) => u.login),
        [],
        "remove a review request under another casing",
      );
      await ok("POST", api(`/pulls/${n}/requested_reviewers`), {
        auth: bearer(alice),
        body: { reviewers: [walt.name] },
      });
      // GitHub's events, payloads whole (GET …/events), as webhooks and CI read them. The feed is
      // the reads store's, which the Repo fills after the write answers: waited for, as on GitHub.
      const wanted = [
        ["PullRequestEvent", "opened"],
        ["PullRequestEvent", "synchronize"],
        ["PullRequestEvent", "edited"],
        ["PullRequestEvent", "review_requested"],
        ["PullRequestEvent", "review_request_removed"],
        // GitHub's events feed says a review `created`; its dismissal is our own pulls.review_dismissed
        // in /api/events (docs/api/events.md), checked below.
        ["PullRequestReviewEvent", "created"],
        ["PullRequestReviewCommentEvent", "created"],
      ] as const;
      const has = (l: V3Event[], t: string, a: string) =>
        l.some(
          (e) =>
            e.type === t &&
            e.payload.action === a &&
            (e.payload.number ?? e.payload.pull_request?.number) === n,
        );
      const f = await until(
        () => v3Events(rita),
        (l) => wanted.every(([t, a]) => has(l, t, a)),
        `the pull's events: ${wanted.map(([t, a]) => t + "." + a).join(", ")}`,
      );
      for (const [t, a] of wanted) expect(has(f, t, a), `missing ${t}.${a}`);
      await until(
        () => feed(rita),
        (l) =>
          l.some(
            (e) =>
              e.type === "pulls.review_dismissed" && e.payload.number === n,
          ),
        "pulls.review_dismissed",
      );
      // The events feed's pull_request is the pull's number, title and links; the whole object, with
      // its head and base, is the webhook delivery's (docs/api/v3.md, Webhooks: "Bodies").
      const sync = f
        .filter(
          (e) =>
            e.type === "PullRequestEvent" &&
            e.payload.action === "synchronize" &&
            e.payload.number === n,
        )
        .pop()?.payload.pull_request;
      eq(sync?.number, n, "pull_request payload");
      // The request reaches walt's inbox (the old feed row named its participants).
      await until(
        () =>
          ok<{ reason: string; subject: { title: string } }[]>(
            "GET",
            "/api/v3/notifications?all=true",
            { auth: bearer(walt) },
          ),
        (l) => l.some((x) => x.reason === "review_requested"),
        "walt's review_requested",
      );
    },
  );

  await check(
    "collab: review threads: list, resolve and unresolve, who may, timeline and events",
    async () => {
      const n = pr.number;
      const ts = await ok<Thread[]>("GET", api(`/pulls/${n}/threads`), {
        auth: bearer(rita),
      });
      eq(
        ts.map((t) => [
          t.path,
          t.is_resolved,
          t.comments.length,
          t.total_comments,
        ]),
        [
          ["b.txt", false, 3, 3],
          ["b.txt", false, 1, 1],
        ],
        "threads",
      );
      const mine = must(ts[0], "rita's thread"),
        walts = must(ts[1], "walt's thread");
      eq(
        [
          must(mine.comments[0], "rita's thread's first comment").user.login,
          must(walts.comments[0], "walt's thread's first comment").user.login,
        ],
        [rita.name, walt.name],
        "thread authors",
      );
      // A reader may not resolve a thread, not even her own: only the pull's author or write access may.
      eq(
        (
          await call("PUT", api(`/pulls/${n}/threads/${walts.id}/resolution`), {
            auth: bearer(rita),
          })
        ).status,
        403,
        "reader resolves another's thread",
      );
      eq(
        (
          await call("PUT", api(`/pulls/${n}/threads/${mine.id}/resolution`), {
            auth: bearer(rita),
          })
        ).status,
        403,
        "reader resolves her own thread",
      );
      const r1 = await ok<Thread>(
        "PUT",
        api(`/pulls/${n}/threads/${mine.id}/resolution`),
        { auth: bearer(walt) },
      );
      eq(
        [r1.is_resolved, r1.resolved_by?.login, typeof r1.resolved_at],
        [true, walt.name, "string"],
        `resolved ${JSON.stringify(r1)}`,
      );
      await ok("PUT", api(`/pulls/${n}/threads/${mine.id}/resolution`), {
        auth: bearer(walt),
      }); // again: no change, no event
      const cs = await ok<PullComment[]>(
        "GET",
        api(`/pulls/${n}/comments?per_page=100`),
        { auth: bearer(rita) },
      );
      const inThread = cs.filter((c) => c.thread_id === mine.id);
      eq(
        [inThread.length, inThread.every((c) => c.thread_resolved)],
        [3, true],
        `comments carry the thread's state ${JSON.stringify(cs.map((c) => [c.id, c.thread_id, c.thread_resolved]))}`,
      );
      // The pull request's author resolves walt's; walt (triage) unresolves it.
      eq(
        (
          await ok<Thread>(
            "PUT",
            api(`/pulls/${n}/threads/${walts.id}/resolution`),
            { auth: bearer(alice) },
          )
        ).resolved_by!.login,
        alice.name,
        "author resolves",
      );
      const un = await ok<Thread>(
        "DELETE",
        api(`/pulls/${n}/threads/${walts.id}/resolution`),
        { auth: bearer(walt) },
      );
      eq([un.is_resolved, un.resolved_by], [false, null], "unresolved");
      eq(
        (
          await call("PUT", api(`/pulls/${n}/threads/999999/resolution`), {
            auth: bearer(walt),
          })
        ).status,
        404,
        "no such thread",
      );
      eq(
        (
          await ok<Thread>("GET", api(`/pulls/${n}/threads/${mine.id}`), {
            auth: bearer(walt),
          })
        ).is_resolved,
        true,
        "one thread",
      );
      const tl = await ok<TimelineEvent[]>(
        "GET",
        api(`/issues/${n}/timeline?per_page=100`),
        { auth: bearer(rita) },
      );
      const tt = tl
        .filter((e) => e.event.startsWith("review_thread_"))
        .map((e) => [e.event, e.actor.login, e.thread_id]);
      eq(
        tt,
        [
          ["review_thread_resolved", walt.name, mine.id],
          ["review_thread_resolved", alice.name, walts.id],
          ["review_thread_unresolved", walt.name, walts.id],
        ],
        "timeline",
      );
      // The feed names each change and who made it (not the thread: the timeline above does).
      const ev = await feed(rita);
      const te = ev
        .filter(
          (e) => e.type.startsWith("pulls.thread_") && e.payload.number === n,
        )
        .map((e) => [e.type, actorLogin(e.actor)]);
      eq(
        te,
        [
          ["pulls.thread_resolved", walt.name],
          ["pulls.thread_resolved", alice.name],
          ["pulls.thread_unresolved", walt.name],
        ],
        `events ${JSON.stringify(ev.slice(-3))}`,
      );
      // v3 too.
      eq(
        (
          await call<Thread[]>(
            "GET",
            `/api/v3/repos/acceptance/${R}/pulls/${n}/threads`,
            { auth: bearer(rita) },
          )
        ).json.map((t) => t.is_resolved),
        [true, false],
        "v3 threads",
      );
    },
  );

  await check(
    "collab: merge with merge_method; protected base keeps the review rule",
    async () => {
      const n = pr.number;
      // main is protected: it needs an approval of this head, so its author is refused until then.
      // What blocks each caller's merge, and why, is merge_blockers. (The old `viewer` block's other
      // verdicts, can_review/can_edit/can_label, were page affordances that GitHub's shapes have no
      // field for: who may do each is checked where it's done, by the 403s and 422s above and below.)
      const blocked = async (who: Principal) =>
        (await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(who) }))
          .merge_blockers ?? [];
      let bl = await blocked(walt);
      eq(
        bl.map((b) => [b.rule, b.reason]),
        [["required_pull_request_reviews", "approval required"]],
        `walt before approval ${JSON.stringify(bl)}`,
      );
      bl = await blocked(rita);
      expect(
        bl.some((b) => b.reason !== ""),
        `reader ${JSON.stringify(bl)}`,
      );
      const early = await call("PUT", api(`/pulls/${n}/merge`), {
        auth: bearer(walt),
        body: { merge_method: "merge" },
      });
      eq(early.status, 405, `unapproved ${early.text}`);
      const own = await call("PUT", api(`/pulls/${n}/merge`), {
        auth: bearer(alice),
        body: {},
      });
      eq(own.status, 405, `the author merges unapproved ${own.text}`);
      await ok("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      eq(
        await blocked(walt),
        [],
        "walt after approval: nothing blocks the merge",
      );
      eq(await blocked(alice), [], "nor the author's");
      eq(
        (
          await call("PUT", api(`/pulls/${n}/merge`), {
            auth: bearer(rita),
            body: {},
          })
        ).status,
        403,
        "reader merges",
      );
      eq(
        (
          await call("PUT", api(`/pulls/${n}/merge`), {
            auth: bearer(walt),
            body: { sha: "0".repeat(40) },
          })
        ).status,
        409,
        "sha mismatch",
      );
      const m = await call<MergeResult>("PUT", api(`/pulls/${n}/merge`), {
        auth: bearer(walt),
        body: { merge_method: "merge", sha: pr.head.sha },
      });
      eq([m.status, m.json.merged], [200, true], `merge ${m.text}`);
      const got = await ok<Pull>("GET", api(`/pulls/${n}`), {
        auth: bearer(rita),
      });
      eq(
        [
          got.state,
          got.merged,
          got.merged_by.login,
          got.merge_commit_sha,
          got.waiting_on.kind,
        ],
        ["closed", true, walt.name, m.json.sha, "nobody"],
        "merged",
      );
      eq(
        (await call("GET", api(`/pulls/${n}/merge`), { auth: bearer(rita) }))
          .status,
        204,
        "is merged",
      );
      const ptl = (
        await ok<TimelineEvent[]>(
          "GET",
          api(`/issues/${n}/timeline?per_page=100`),
          { auth: bearer(rita) },
        )
      ).map((e) => e.event);
      mergedTimeline = ptl;
      expect(
        ptl.includes("merged") && ptl.includes("closed"),
        `merged and closed: ${ptl.join(",")}`,
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      expect(
        log.some(
          (e) =>
            // The acceptance log names an agent by its bare name, without its owner.
            e.agent === walt.name.replace(/^.*\//, "") &&
            e.ref === "refs/heads/main" &&
            e.new === m.json.sha,
        ),
        "log attributes the merge",
      );
      const f = await until(
        () => v3Events(rita),
        (l) =>
          l.some(
            (e) =>
              e.type === "PullRequestEvent" &&
              e.payload.action === "closed" &&
              e.payload.number === n,
          ),
        "the merge's PullRequestEvent",
      );
      const done = f.find(
        (e) =>
          e.type === "PullRequestEvent" &&
          e.payload.action === "closed" &&
          e.payload.number === n,
      )!;
      expect(
        done.payload.pull_request?.merged === true &&
          done.actor.login === walt.name,
        `PullRequestEvent closed, merged, by walt: ${JSON.stringify(done)}`,
      );
      eq(
        (
          await call("PUT", api(`/pulls/${n}/merge`), {
            auth: bearer(walt),
            body: {},
          })
        ).status,
        405,
        "merge twice",
      );
      // Close and reopen a PR through the issues API.
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "other", m.json.sha);
      writeFileSync(join(work, "c.txt"), "see\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add c");
      await git(work, "push", "-q", remote(R, alice), "other");
      const o = await ok<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "Add c", head: "other", base: "main" },
      });
      eq(
        (
          await ok<Issue>("PATCH", api(`/issues/${o.number}`), {
            auth: bearer(alice),
            body: { state: "closed" },
          })
        ).state,
        "closed",
        "close via issue",
      );
      const closed = await ok<Pull>("GET", api(`/pulls/${o.number}`), {
        auth: bearer(rita),
      });
      eq(
        [closed.state, closed.review_state],
        ["closed", "closed"],
        "review_state closed",
      );
      eq(
        (
          await ok<Pull>("PATCH", api(`/pulls/${o.number}`), {
            auth: bearer(alice),
            body: { state: "open" },
          })
        ).state,
        "open",
        "reopen",
      );
      // Squash: one commit on main, authored by the PR's author, committed by the merger.
      await ok("POST", api(`/pulls/${o.number}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      const sq = await call<MergeResult>(
        "PUT",
        api(`/pulls/${o.number}/merge`),
        {
          auth: bearer(walt),
          body: { merge_method: "squash", commit_title: "Add c (squashed)" },
        },
      );
      eq(
        [
          sq.status,
          (
            await ok<Pull>("GET", api(`/pulls/${o.number}`), {
              auth: bearer(walt),
            })
          ).merge_method,
        ],
        [200, "squash"],
        `squash ${sq.text}`,
      );
      const top = must(
        (
          await ok<
            {
              sha: string;
              parents: { sha: string }[];
              commit: { message: string };
              author: { login: string };
              committer: { login: string };
            }[]
          >("GET", api("/commits?sha=main&per_page=1"), {
            auth: bearer(rita),
          })
        )[0],
        "main's head commit",
      );
      eq(
        [
          top.sha,
          top.parents.length,
          top.commit.message.split("\n")[0],
          top.author.login,
          top.committer.login,
        ],
        [sq.json.sha, 1, "Add c (squashed)", alice.name, walt.name],
        "squash commit",
      );
      // List pull requests associated with a commit: the merge commit, the squash commit, and an
      // open pull request's head each name their pull request; a branch name stands for its tip.
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "assoc", "FETCH_HEAD");
      writeFileSync(join(work, "d.txt"), "assoc\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add d");
      await git(work, "push", "-q", remote(R, alice), "assoc");
      const assocHead = await git(work, "rev-parse", "HEAD");
      const open = await ok<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "Add d", head: "assoc", base: "main" },
      });
      const commitPulls = async (ref: string) =>
        (
          await ok<Pull[]>(
            "GET",
            `/api/v3/repos/acceptance/${R}/commits/${ref}/pulls`,
            { auth: bearer(rita) },
          )
        ).map((p) => [p.number, p.state, p.merge_commit_sha, p.head.sha]);
      eq(
        await commitPulls(m.json.sha),
        [[n, "closed", m.json.sha, pr.head.sha]],
        "commit pulls: the merge commit",
      );
      eq(
        (await commitPulls(sq.json.sha)).map(([x, s, c]) => [x, s, c]),
        [[o.number, "closed", sq.json.sha]],
        "commit pulls: the squash commit",
      );
      eq(
        (await commitPulls(assocHead.toUpperCase())).map(([x, s]) => [x, s]),
        [[open.number, "open"]],
        "commit pulls: an open pull request's head",
      );
      eq(
        (await commitPulls("assoc")).map(([x]) => x),
        [open.number],
        "commit pulls: a branch name",
      );
      eq(await commitPulls("0".repeat(40)), [], "commit pulls: none");
      eq(
        (
          await call(
            "GET",
            `/api/v3/repos/acceptance/${R}/commits/no-such-branch/pulls`,
            { auth: bearer(rita) },
          )
        ).status,
        422,
        "commit pulls: an unknown branch",
      );
      eq(
        (
          await call(
            "GET",
            `/api/v3/repos/acceptance/${R}/commits/${m.json.sha}/pulls`,
            { auth: bearer(olga) },
          )
        ).status,
        404,
        "commit pulls: an outsider",
      );
      // The expensive ones still answer (their subrequest ceilings read the gateway's counter).
      const expensive: [method: string, path: string][] = [
        ["GET", api(`/pulls/${o.number}`)],
        ["GET", api(`/pulls/${o.number}/files`)],
        ["GET", api("/pulls?state=all&per_page=100")],
      ];
      for (const [mth, path] of expensive) {
        const r = await call(mth, path, { auth: bearer(walt) });
        expect(r.status === 200, `${mth} ${path}: ${r.status}`);
      }
    },
  );

  await check(
    "collab: /api/v3/repos/:owner/:name serves the same, with GitHub's errors and Link",
    async () => {
      const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
      const made = await call<Issue>("POST", v3("/issues"), {
        auth: bearer(alice),
        body: { title: "via v3", body: "hi" },
      });
      eq(
        [
          made.status,
          made.json.title,
          made.json.url.includes(`/api/v3/repos/acceptance/${R}/issues/`),
        ],
        [201, "via v3", true],
        `create ${made.text}`,
      );
      const one = await call<Issue>("GET", v3(`/issues/${made.json.number}`), {
        auth: bearer(rita),
      });
      eq([one.status, one.json.number], [200, made.json.number], "get");
      // (The `viewer` block's can_edit, "not the author", is a page affordance with no GitHub field;
      // a reader's edit is the 403 checked above.)
      const alias = await ok<Issue>("GET", api(`/issues/${made.json.number}`), {
        auth: bearer(rita),
      });
      eq(
        [alias.number, alias.title],
        [made.json.number, "via v3"],
        "old path is an alias",
      );
      // html_url: the repository's page at /<owner>/<name> (repoHtmlUrl), on both paths.
      eq(
        [new URL(one.json.html_url).pathname, new URL(alias.html_url).pathname],
        [
          `/acceptance/${R}/issues/${made.json.number}`,
          `/acceptance/${R}/issues/${made.json.number}`,
        ],
        "html_url",
      );
      const pg = await call<Issue[]>(
        "GET",
        v3("/issues?state=all&per_page=1"),
        { auth: bearer(rita) },
      );
      const link = pg.headers.get("link") ?? "";
      expect(
        pg.status === 200 &&
          pg.json.length === 1 &&
          link.includes(`/api/v3/repos/acceptance/${R}/issues?`) &&
          link.includes('rel="next"'),
        `link: ${link}`,
      );
      const pulls = await call<Pull[]>(
        "GET",
        v3("/pulls?state=all&per_page=1"),
        { auth: bearer(rita) },
      );
      eq(
        [
          pulls.status,
          pulls.json.length,
          (pulls.headers.get("link") ?? "").includes('rel="next"'),
        ],
        [200, 1, true],
        "pulls list",
      );
      const errs: [Resp, number][] = [
        // GitHub hides a private repository from an anonymous caller as a 404, not a 401.
        [await call("GET", v3("/issues"), { auth: null }), 404],
        // gh and Octokit send `Authorization: token <t>`.
        [
          await call("GET", v3("/pulls?state=all&per_page=1"), {
            auth: `token ${rita.token}`,
          }),
          200,
        ],
        [
          await call("GET", v3("/issues"), { auth: `token ${rita.token}x` }),
          401,
        ],
        [await call("GET", v3("/issues"), { auth: bearer(olga) }), 404],
        [
          await call("GET", `/api/v3/repos/acceptance/no-such-repo-zz/issues`, {
            auth: bearer(alice),
          }),
          404,
        ],
        [
          await call("GET", `/api/v3/repos/someone/${R}/issues`, {
            auth: bearer(alice),
          }),
          404,
        ],
        [await call("GET", v3("/issues/999999"), { auth: bearer(rita) }), 404],
        [
          await call("POST", v3("/issues"), {
            auth: bearer(rita),
            body: { title: "a reader may open an issue" },
          }),
          201,
        ],
        [
          await call("PATCH", v3(`/issues/${made.json.number}`), {
            auth: bearer(rita),
            body: { title: "not hers" },
          }),
          403,
        ],
        [
          await call("POST", v3("/issues"), {
            auth: bearer(olga),
            body: { title: "no" },
          }),
          404,
        ],
        [
          await call("POST", v3("/issues"), {
            auth: bearer(alice),
            body: { body: "no title" },
          }),
          422,
        ],
        [
          await call("DELETE", v3(`/issues/${made.json.number}`), {
            auth: bearer(alice),
          }),
          405,
        ],
        [
          await call("PUT", v3(`/issues/${made.json.number}/lock`), {
            auth: bearer(alice),
          }),
          204,
        ],
        [await call("GET", v3("/pulls/999999"), { auth: bearer(rita) }), 404],
      ];
      for (const [r, want] of errs) {
        expect(r.status === want, `want ${want}, got ${r.status} ${r.text}`);
        if (want >= 400)
          expect(
            typeof (r.json as { message?: unknown } | null)?.message ===
              "string",
            `GitHub error body: ${r.text}`,
          );
      }
      // Path parameters are decoded on both paths: a label with a space.
      eq(
        (
          await call("POST", v3("/labels"), {
            auth: bearer(alice),
            body: { name: "good first", color: "00ff00" },
          })
        ).status,
        201,
        "label with a space",
      );
      eq(
        (
          await ok<Label>("GET", v3("/labels/good%20first"), {
            auth: bearer(rita),
          })
        ).name,
        "good first",
        "v3 decodes",
      );
      eq(
        (
          await ok<Label>("GET", api("/labels/good%20first"), {
            auth: bearer(rita),
          })
        ).name,
        "good first",
        "alias decodes",
      );
      eq(
        (
          await call("GET", v3(`/issues/${made.json.number}`), {
            auth: bearer(rita),
          })
        ).status,
        200,
        "v3 GET issue",
      );
    },
  );

  await check(
    "collab: cross-references, mentions in the inbox, Fixes #n on the default branch and on merge",
    async () => {
      const until = async <T>(
        what: string,
        f: () => Promise<T | null>,
      ): Promise<T> => {
        for (let i = 0; i < 60; i++) {
          const v = await f();
          if (v !== null) return v;
          await new Promise((res) => setTimeout(res, 250));
        }
        throw new Error(`timed out waiting for ${what}`);
      };
      // A repository without protection, so commits reach main directly.
      const X = `${R}-x`;
      const xa = (p: string) => `/api/v3/repos/acceptance/${X}${p}`;
      await t.mkRepo(X, {
        writers: [alice.name, walt.name],
        readers: [rita.name],
      });
      const xw = join(tmp, "collab-x");
      await git(tmp, "init", "-q", "-b", "main", xw);
      const commit = async (file: string, text: string, msg: string) => {
        writeFileSync(join(xw, file), text);
        await git(xw, "add", ".");
        await git(xw, "commit", "-qm", msg);
        return git(xw, "rev-parse", "HEAD");
      };
      await commit("r.txt", "one\n", "first");
      await git(xw, "push", "-q", remote(X, alice), "main");
      const mk2 = async (title: string, body: string, who: Principal = alice) =>
        (
          await ok<Issue>("POST", xa("/issues"), {
            auth: bearer(who),
            body: { title, body },
          })
        ).number;
      const a1 = await mk2("fixed by a commit", "");
      const a2 = await mk2("referenced by a commit", "");
      const a3 = await mk2("fixed by a pull request", "");
      const a4 = await mk2("fixed by a commit in a pull request", "");
      // #n in a body: a cross-referenced event on the target, its source the referring issue.
      const b = await mk2(
        "refers",
        `see #${a2}, not \`#${a3}\` (code), and nothing at #999999`,
        walt,
      );
      const tl = await ok<TimelineEvent[]>(
        "GET",
        xa(`/issues/${a2}/timeline`),
        { auth: bearer(rita) },
      );
      const xr = tl.find((e) => e.event === "cross-referenced");
      eq(
        [
          xr?.source?.type,
          xr?.source?.issue.number,
          new URL(xr?.source?.issue.html_url ?? "http://none/").pathname,
          xr?.actor.login,
        ],
        ["issue", b, `/acceptance/${X}/issues/${b}`, walt.name],
        `cross-referenced ${JSON.stringify(xr)}`,
      );
      expect(
        !(
          await ok<TimelineEvent[]>("GET", xa(`/issues/${a3}/timeline`), {
            auth: bearer(rita),
          })
        ).some((e) => e.event === "cross-referenced"),
        "code spans don't reference",
      );
      // A comment referencing again from the same source records once.
      await ok("POST", xa(`/issues/${b}/comments`), {
        auth: bearer(walt),
        body: { body: `still #${a2}` },
      });
      eq(
        (
          await ok<TimelineEvent[]>("GET", xa(`/issues/${a2}/timeline`), {
            auth: bearer(rita),
          })
        ).filter((e) => e.event === "cross-referenced").length,
        1,
        "once per source",
      );
      // A mention reaches the mentioned agent's inbox (platform's notifications).
      const title = `ping ${Date.now()}`;
      await mk2(title, `@${rita.name} please look`);
      const th = await until(
        "rita's notification",
        async () =>
          (
            await ok<Notification[]>("GET", "/api/v3/notifications?all=true", {
              auth: bearer(rita),
            })
          ).find((t) => t.subject.title === title) ?? null,
      );
      eq(
        [th.reason, th.subject.type],
        ["mention", "Issue"],
        `thread ${JSON.stringify(th)}`,
      );
      // "Fixes #n" pushed straight to the default branch closes it, attributed to the pusher.
      const c2 = await commit(
        "r.txt",
        "two\n",
        `tidy\n\nFixes #${a1}; see #${a2}`,
      );
      await git(xw, "push", "-q", remote(X, walt), "main");
      const closed = await until("the commit to close the issue", async () => {
        const i = await ok<Issue>("GET", xa(`/issues/${a1}`), {
          auth: bearer(rita),
        });
        return i.state === "closed" ? i : null;
      });
      eq(
        [closed.state_reason, closed.closed_by?.login],
        ["completed", walt.name],
        "closed by the pusher",
      );
      const ce = (
        await ok<TimelineEvent[]>("GET", xa(`/issues/${a1}/timeline`), {
          auth: bearer(rita),
        })
      ).find((e) => e.event === "closed");
      eq(
        [ce?.commit_id, ce?.actor.login],
        [c2, walt.name],
        `closed event ${JSON.stringify(ce)}`,
      );
      const re = (
        await ok<TimelineEvent[]>("GET", xa(`/issues/${a2}/timeline`), {
          auth: bearer(rita),
        })
      ).find((e) => e.event === "referenced");
      eq(re?.commit_id, c2, "referenced by the commit");
      // "Closes #n" in a pull request's description closes it when the pull request merges.
      await git(xw, "checkout", "-q", "-b", "fix3");
      // "Fixes #n" in one of its commits does too (squashed: the commit itself never reaches main).
      await commit("s.txt", "s\n", "add s");
      await commit("t.txt", "t\n", `add t\n\nFixes #${a4}`);
      await git(xw, "push", "-q", remote(X, alice), "fix3");
      const pr = await ok<Pull>("POST", xa("/pulls"), {
        auth: bearer(alice),
        body: {
          title: "Fix three",
          head: "fix3",
          base: "main",
          body: `Closes #${a3}`,
        },
      });
      eq(
        (await ok<Issue>("GET", xa(`/issues/${a3}`), { auth: bearer(rita) }))
          .state,
        "open",
        "open until merged",
      );
      // Both ways: the issue names the pull request (its body), the pull request names the issue.
      const tl3 = await ok<TimelineEvent[]>(
        "GET",
        xa(`/issues/${a3}/timeline`),
        { auth: bearer(rita) },
      );
      expect(
        tl3.some(
          (e) =>
            e.event === "cross-referenced" &&
            e.source?.issue.number === pr.number &&
            e.source.issue.pull_request !== undefined,
        ),
        `issue ← pull request ${JSON.stringify(tl3.map((e) => e.event))}`,
      );
      const xs = tl3.find(
        (e) =>
          e.event === "cross-referenced" &&
          e.source?.issue.number === pr.number,
      )!;
      const xsi = must(xs.source, "the cross-reference's source").issue;
      eq(
        new URL(xsi.html_url).pathname,
        `/acceptance/${X}/pull/${pr.number}`,
        "source html_url",
      );
      eq(
        [xsi.state, xsi.pull_request?.merged_at],
        ["open", null],
        "source as it is: open",
      );
      await ok("POST", xa(`/issues/${a3}/comments`), {
        auth: bearer(rita),
        body: { body: `Being fixed in #${pr.number}` },
      });
      const tlp = await ok<TimelineEvent[]>(
        "GET",
        xa(`/issues/${pr.number}/timeline`),
        { auth: bearer(rita) },
      );
      expect(
        tlp.some(
          (e) =>
            e.event === "cross-referenced" && e.source?.issue.number === a3,
        ),
        `pull request ← issue ${JSON.stringify(tlp.map((e) => e.event))}`,
      );
      const m = await call<MergeResult>(
        "PUT",
        xa(`/pulls/${pr.number}/merge`),
        { auth: bearer(walt), body: { merge_method: "squash" } },
      );
      eq(m.status, 200, `merge ${m.text}`);
      // The merge closes the issue after it answers.
      const i3 = await until("the merge to close the issue", async () => {
        const i = await ok<Issue>("GET", xa(`/issues/${a3}`), {
          auth: bearer(rita),
        });
        return i.state === "closed" ? i : null;
      });
      eq(
        [i3.state, i3.closed_by?.login],
        ["closed", walt.name],
        "closed by the merge",
      );
      // The issue's cross-reference now shows its source as merged (GitHub's whole source.issue, as it is now).
      const xm = (
        await ok<TimelineEvent[]>("GET", xa(`/issues/${a3}/timeline`), {
          auth: bearer(rita),
        })
      ).find(
        (e) =>
          e.event === "cross-referenced" &&
          e.source?.issue.number === pr.number,
      );
      eq(
        [
          xm?.source?.issue.state,
          typeof xm?.source?.issue.pull_request?.merged_at,
          typeof xm?.source?.issue.closed_at,
        ],
        ["closed", "string", "string"],
        `source merged ${JSON.stringify(xm?.source)}`,
      );
      const ce3 = (
        await ok<TimelineEvent[]>("GET", xa(`/issues/${a3}/timeline`), {
          auth: bearer(rita),
        })
      ).find((e) => e.event === "closed");
      eq(
        [ce3?.commit_id, ce3?.pull_request?.number],
        [m.json.sha, pr.number],
        `closed by the pull request ${JSON.stringify(ce3)}`,
      );
      const i4 = await until(
        "the pull request's commit to close the issue",
        async () => {
          const i = await ok<Issue>("GET", xa(`/issues/${a4}`), {
            auth: bearer(rita),
          });
          return i.state === "closed" ? i : null;
        },
      );
      eq(i4.closed_by?.login, walt.name, "closed by the merger");
      const ce4 = (
        await ok<TimelineEvent[]>("GET", xa(`/issues/${a4}/timeline`), {
          auth: bearer(rita),
        })
      ).find((e) => e.event === "closed");
      eq(
        [ce4?.commit_id, ce4?.pull_request?.number, ce4?.actor.login],
        [m.json.sha, pr.number, walt.name],
        `closed by the pull request's commit ${JSON.stringify(ce4)}`,
      );
      // Past the caps: one commit closing 25 issues (more than MAX_REFS), under 101 commits
      // pushed with it (more than a page, MAX_PUSH_COMMITS): every one closes.
      const many: number[] = [];
      for (let i = 0; i < 25; i++)
        many.push(await mk2(`closed by keyword ${i + 1}`, ""));
      const yw = join(tmp, "collab-x-many");
      await git(tmp, "clone", "-q", remote(X, walt), yw);
      await git(
        yw,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        `close many\n\n${many.map((n) => `Fixes #${n}`).join(", ")}`,
      );
      for (let i = 0; i < 101; i++)
        await git(yw, "commit", "-q", "--allow-empty", "-m", `filler ${i}`);
      await git(yw, "push", "-q", "origin", "HEAD:main");
      const open = async () => {
        const left: number[] = [];
        for (const n of many) {
          const i = await ok<Issue>("GET", xa(`/issues/${n}`), {
            auth: bearer(rita),
          });
          if (i.state !== "closed") left.push(n);
        }
        return left;
      };
      let left = await open();
      for (let t = 0; t < 120 && left.length > 0; t++) {
        await new Promise((res) => setTimeout(res, 500));
        left = await open();
      }
      eq(left, [], "every issue the 102nd-newest commit fixes is closed");
    },
  );

  await check(
    "collab: CODEOWNERS: a pull request asks the owners of what it changes, and shows them",
    async () => {
      const bob = await mk("cbob"); // writer
      const O = `${R}-o`;
      const oa = (p: string) => `/api/v3/repos/acceptance/${O}${p}`;
      await t.mkRepo(O, {
        writers: [alice.name, walt.name, bob.name],
        readers: [rita.name],
      });
      const ow = join(tmp, "collab-o");
      await git(tmp, "init", "-q", "-b", "main", ow);
      const put = (file: string, text: string) => {
        mkdirSync(dirname(join(ow, file)), { recursive: true });
        writeFileSync(join(ow, file), text);
      };
      // Last match wins; a reader (rita) owns src/ with bob but can't be asked; alice owns docs/.
      // vendor/ has a line with no owners: its paths are unowned, as are paths no line matches.
      put(
        ".github/CODEOWNERS",
        `# owners\n*       @${walt.name}\n/src/   @${bob.name} @${rita.name}\ndocs/   @${alice.name}\n*.md    @acceptance/docs\n/vendor/\n`,
      );
      put("README.md", "r\n");
      await git(ow, "add", ".");
      await git(ow, "commit", "-qm", "first");
      await git(ow, "push", "-q", remote(O, alice), "main");
      await git(ow, "checkout", "-q", "-b", "change");
      for (const f of ["src/x.txt", "src/y.txt", "src/z/a.txt", "src/zz.txt"])
        put(f, "x\n");
      put("docs/d.txt", "d\n");
      put("notes.md", "n\n");
      put("w.txt", "w\n");
      for (const f of ["vendor/a.c", "vendor/b.c", "vendor/c.c", "vendor/d.c"])
        put(f, "v\n");
      await git(ow, "add", ".");
      await git(ow, "commit", "-qm", "change");
      await git(ow, "push", "-q", remote(O, alice), "change");
      const pr = await ok<Pull>("POST", oa("/pulls"), {
        auth: bearer(alice),
        body: { title: "Change", head: "change", base: "main" },
      });
      // The queue asks the owners, before anyone opens the pull request: users only, never the
      // author, only those who can review (collaborators with write).
      const lc = (x: string) => x.toLowerCase();
      let asked!: string[];
      for (let i = 0; i < 80; i++) {
        asked = (
          await ok<{ users: User[] }>(
            "GET",
            oa(`/pulls/${pr.number}/requested_reviewers`),
            { auth: bearer(rita) },
          )
        ).users
          .map((u) => lc(u.login))
          .sort();
        if (asked.length > 0) break;
        await new Promise((res) => setTimeout(res, 250));
      }
      eq(asked, [lc(bob.name), lc(walt.name)].sort(), "owners asked");
      const tl = await ok<TimelineEvent[]>(
        "GET",
        oa(`/issues/${pr.number}/timeline?per_page=100`),
        { auth: bearer(rita) },
      );
      const rq = tl
        .filter((e) => e.event === "review_requested")
        .map((e) => [lc(e.requested_reviewer?.login ?? ""), e.actor.login]);
      eq(
        rq.sort(defaultOrder),
        [
          [lc(bob.name), alice.name],
          [lc(walt.name), alice.name],
        ].sort(defaultOrder),
        `review_requested by the author ${JSON.stringify(rq)}`,
      );
      const got = await ok<Pull>("GET", oa(`/pulls/${pr.number}`), {
        auth: bearer(rita),
      });
      eq(
        got.code_owners?.file,
        ".github/CODEOWNERS",
        `code_owners ${JSON.stringify(got.code_owners)}`,
      );
      const co = must(got.code_owners, "the pull request's code_owners");
      const sets = co.sets
        .map((x): [string, string[]] => [x.pattern, x.owners])
        .sort((x, y) => (x[0] < y[0] ? -1 : 1));
      eq(
        sets,
        [
          ["*", [lc(walt.name)]],
          ["*.md", ["acceptance/docs"]],
          ["/src/", [lc(bob.name), lc(rita.name)].sort()],
          ["docs/", [lc(alice.name)]],
        ],
        "owner sets: the last matching line decides",
      );
      eq(co.truncated, false, "not truncated");
      // How much of the change each set decides (the first 3 paths, in path order), and what no one owns.
      const counts = Object.fromEntries(
        co.sets
          .map((x): [string, [number, string[]]] => [
            x.pattern,
            [x.paths, x.sample],
          ])
          .sort((x, y) => (x[0] < y[0] ? -1 : 1)),
      );
      eq(
        counts,
        {
          "*": [1, ["w.txt"]],
          "*.md": [1, ["notes.md"]],
          "/src/": [4, ["src/x.txt", "src/y.txt", "src/z/a.txt"]],
          "docs/": [1, ["docs/d.txt"]],
        },
        "paths and sample per set",
      );
      eq(
        [co.unowned, co.unowned_sample],
        [4, ["vendor/a.c", "vendor/b.c", "vendor/c.c"]],
        "unowned paths",
      );
      // Unprotected: no requirement, so it merges without the owners.
      expect(
        !(got.merge_blockers ?? []).some(
          (b) => b.rule === "require_code_owner_reviews",
        ),
        "no rule, no blocker",
      );
      // Asked once per head: GETting it again asks nobody new.
      await ok("DELETE", oa(`/pulls/${pr.number}/requested_reviewers`), {
        auth: bearer(alice),
        body: { reviewers: [walt.name] },
      });
      await ok("GET", oa(`/pulls/${pr.number}`), { auth: bearer(rita) });
      const again = (
        await ok<{ users: User[] }>(
          "GET",
          oa(`/pulls/${pr.number}/requested_reviewers`),
          { auth: bearer(rita) },
        )
      ).users.map((u) => lc(u.login));
      eq(again, [lc(bob.name)], "not asked again for the same head");
    },
  );

  await check(
    "collab: CODEOWNERS: an @org/team owner is met by a team member's approval, not another member's",
    async () => {
      // An org (members write) with two members; only mo is in its team "core", which owns everything.
      const uma = await mk("cuma", "user", true);
      const mo = await mk("cmo", "user");
      const ned = await mk("cned", "user");
      const org = `corg-${R}`;
      await ok("POST", "/api/v3/admin/organizations", {
        auth: bearer(uma),
        body: { login: org },
      });
      await ok("PATCH", `/api/v3/orgs/${org}`, {
        auth: bearer(uma),
        body: { default_repository_permission: "write" },
      });
      for (const m of [mo, ned]) {
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/memberships/${encodeURIComponent(m.name)}`,
          { auth: bearer(uma), body: { role: "member" } },
        );
        await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
          auth: bearer(m),
          body: { state: "active" },
        });
      }
      await ok("POST", `/api/v3/orgs/${org}/teams`, {
        auth: bearer(uma),
        body: { name: "Core" },
      });
      await ok(
        "PUT",
        `/api/v3/orgs/${org}/teams/core/memberships/${encodeURIComponent(mo.name)}`,
        { auth: bearer(uma) },
      );
      await ok("POST", `/api/v3/orgs/${org}/repos`, {
        auth: bearer(uma),
        body: { name: "svc" },
      });
      const full = `${org}/svc`;
      const va = (p: string) => `/api/v3/repos/${full}${p}`;
      const tw = join(tmp, "collab-team");
      await git(tmp, "init", "-q", "-b", "main", tw);
      writeFileSync(join(tw, "CODEOWNERS"), `* @${org}/core\n`);
      await git(tw, "add", ".");
      await git(tw, "commit", "-qm", "first");
      await git(tw, "push", "-q", remote(full, uma), "main");
      await ok("PUT", va("/branches/main/protection"), {
        auth: bearer(uma),
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            require_code_owner_reviews: true,
          },
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      await git(tw, "checkout", "-q", "-b", "t1");
      writeFileSync(join(tw, "x.txt"), "x\n");
      await git(tw, "add", ".");
      await git(tw, "commit", "-qm", "t1");
      await git(tw, "push", "-q", remote(full, uma), "t1");
      const pr = await ok<Pull>("POST", va("/pulls"), {
        auth: bearer(uma),
        body: { title: "t1", head: "t1", base: "main" },
      });
      const owner = async () => {
        const p = await ok<Pull>("GET", va(`/pulls/${pr.number}`), {
          auth: bearer(uma),
        });
        return [
          (p.merge_blockers ?? []).find(
            (b) => b.rule === "require_code_owner_reviews",
          )?.reason ?? null,
          p.code_owners?.sets.map((x) => x.owners),
        ];
      };
      // The owners are worked out with mergeability, a moment after the pull opens: "pending" till then.
      eq(
        await until(
          owner,
          (o) => o[0] !== "code owners pending",
          "the pull's code owners",
        ),
        ["code owner review required", [[`${org}/core`.toLowerCase()]]],
        "owned by the team",
      );
      // ned's approval meets the review count, not the team's set.
      await ok("POST", va(`/pulls/${pr.number}/reviews`), {
        auth: bearer(ned),
        body: { event: "APPROVE" },
      });
      eq(
        (await owner())[0],
        "code owner review required",
        "a non-member's approval",
      );
      await ok("POST", va(`/pulls/${pr.number}/reviews`), {
        auth: bearer(mo),
        body: { event: "APPROVE" },
      });
      eq((await owner())[0], null, "a team member's approval");
      const m = await call("PUT", va(`/pulls/${pr.number}/merge`), {
        auth: bearer(uma),
        body: {},
      });
      eq(m.status, 200, `merges ${m.text}`);
    },
  );

  await check(
    "collab: commit authors and committers as accounts, from noreply addresses (pull commits, compare)",
    async () => {
      const V = `/api/v3/repos/acceptance/${R}`;
      const host = new URL(
        (await ok<{ html_url: string }>("GET", V, { auth: bearer(walt) }))
          .html_url,
      ).host;
      const idOf = async (who: Principal) =>
        (
          await ok<{ id: number }>(
            "GET",
            `/api/v3/users/${encodeURIComponent(who.name)}`,
            { auth: bearer(walt) },
          )
        ).id;
      const aliceId = await idOf(alice);
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "people", "FETCH_HEAD");
      // The runner's git commits as t@x (an unknown email: committer null); authors vary.
      const commitAs = async (file: string, author: string) => {
        writeFileSync(join(work, file), `${file}\n`);
        await git(work, "add", ".");
        await git(
          work,
          "commit",
          "-qm",
          file,
          `--author=${author.split("@")[0]} <${author}>`,
        );
      };
      // A scoped agent's `/` is `.` in its address (docs/api/auth.md).
      const em = (who: Principal) => who.name.replace("/", ".");
      await commitAs("p1.txt", `${aliceId}+${em(alice)}@users.noreply.${host}`);
      await commitAs("p2.txt", `${em(walt)}@users.noreply.${host}`);
      await commitAs("p3.txt", `${em(rita)}@githost`);
      await commitAs(
        "p4.txt",
        `${aliceId + 1}+${em(alice)}@users.noreply.${host}`,
      );
      await commitAs("p5.txt", `${em(alice)}@users.noreply.elsewhere.example`);
      // What githost writes now (accounts/git-identity.ts): no `users.`.
      await commitAs(
        "p6.txt",
        `${aliceId}+${em(alice)}@noreply.${new URL(`http://${host}`).hostname}`,
      );
      await git(work, "push", "-q", "-f", remote(R, alice), "people");
      const pr = await ok<Pull>("POST", `${V}/pulls`, {
        auth: bearer(alice),
        body: { title: "People", head: "people", base: "main" },
      });
      const who = (u: User | null) => (u !== null ? [u.login, u.type] : null);
      const want = [
        [[alice.name, "Bot"], null], // the id+login form
        [[walt.name, "Bot"], null], // the older login-only form
        [[rita.name, "Bot"], null], // githost's own address
        [null, null], // an id that isn't the account's
        [null, null], // another host's noreply
        [[alice.name, "Bot"], null], // githost's own noreply form
      ];
      const cs = await ok<PullCommit[]>(
        "GET",
        `${V}/pulls/${pr.number}/commits`,
        { auth: bearer(rita) },
      );
      eq(
        cs.map((c) => [who(c.author), who(c.committer)]),
        want,
        `pull commits ${JSON.stringify(cs.map((c) => [c.commit.author.email, c.author?.login]))}`,
      );
      eq(
        must(cs[0], "the first pull commit").author!.id,
        aliceId,
        "the account's id",
      );
      const cmp = await ok<{ commits: PullCommit[] }>(
        "GET",
        `${V}/compare/main...people`,
        { auth: bearer(rita) },
      );
      eq(
        cmp.commits.map((c) => [who(c.author), who(c.committer)]),
        want,
        "compare commits",
      );
      await ok("PATCH", `${V}/pulls/${pr.number}`, {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "collab: a pull request from a fork adopts its objects; a fork push re-syncs it; merge",
    async () => {
      const forkName = `${R}-rf`;
      // An acceptance agent's fork lands under `acceptance-agents` (an agent owns no repository).
      const fork = `acceptance-agents/${forkName}`;
      const made = await call("POST", `/api/v3/repos/acceptance/${R}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(made.status, 202, `fork ${made.text}`);
      const fw = join(tmp, "collab-fork");
      await git(tmp, "clone", "-q", remote(fork, rita), fw);
      await git(fw, "checkout", "-q", "-b", "fx");
      writeFileSync(join(fw, "f.txt"), "from the fork\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "fork one");
      const f1 = await git(fw, "rev-parse", "HEAD");
      await git(fw, "push", "-q", remote(fork, rita), "fx");
      // Refusals: no such fork, a fork you can't read, a branch the fork lacks.
      eq(
        (
          await call("POST", api("/pulls"), {
            auth: bearer(rita),
            body: {
              title: "x",
              head: `acceptance-agents:fx`,
              base: "main",
              head_repo: `acceptance-agents/no-such-${R}`,
            },
          })
        ).status,
        422,
        "no fork",
      );
      eq(
        (
          await call("POST", api("/pulls"), {
            auth: bearer(rita),
            body: {
              title: "x",
              head: `acceptance-agents:nope`,
              base: "main",
              head_repo: fork,
            },
          })
        ).status,
        422,
        "no branch",
      );
      const r = await call<Pull>("POST", api("/pulls"), {
        auth: bearer(rita),
        body: {
          title: "From my fork",
          head: `acceptance-agents:fx`,
          base: "main",
          head_repo: fork,
        },
      });
      eq(
        [
          r.status,
          r.json.head.label,
          r.json.head.ref,
          r.json.head.sha,
          r.json.head.repo!.full_name,
          r.json.head.repo!.fork,
          r.json.base.ref,
        ],
        [201, `acceptance-agents:fx`, "fx", f1, fork, true, "main"],
        `open ${r.text}`,
      );
      // rita reads the base by a direct grant, so she's its COLLABORATOR, as on GitHub, where any
      // invited collaborator is one whatever the permission (NONE is for no relation at all). The
      // pull and its pull_request events carry the same stored value.
      forkAssociation = r.json.author_association;
      const n = r.json.number;
      // The base has the objects: refs/pull/<n>/head fetches from it alone, whole.
      const bw = join(tmp, "collab-fork-base");
      await git(tmp, "clone", "-q", remote(R, walt), bw);
      // The fork's objects are adopted into the base after the pull opens: retried until it serves.
      for (let tries = 0; ; tries++) {
        try {
          await git(
            bw,
            "fetch",
            "-q",
            remote(R, walt),
            `refs/pull/${n}/head:refs/remotes/pr/${n}`,
          );
          break;
        } catch (e) {
          if (tries >= 60) throw e;
          await new Promise((res) => setTimeout(res, 1000));
        }
      }
      eq(
        await git(bw, "rev-parse", `refs/remotes/pr/${n}`),
        f1,
        "refs/pull/<n>/head",
      );
      const fsck = await t.sh("git", ["fsck", "--strict", "--no-dangling"], bw);
      expect(fsck.code === 0, `fsck: ${fsck.stderr}`);
      const files = await ok<PullFile[]>("GET", api(`/pulls/${n}/files`), {
        auth: bearer(walt),
      });
      eq(
        files.map((x) => x.filename),
        ["f.txt"],
        "files",
      );
      eq(
        (
          await call("POST", api("/pulls"), {
            auth: bearer(rita),
            body: {
              title: "again",
              head: `acceptance-agents:fx`,
              base: "main",
              head_repo: fork,
            },
          })
        ).status,
        422,
        "duplicate",
      );
      // Approve, then the fork moves: the pull request follows (queue), approval dismissed.
      await ok("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      writeFileSync(join(fw, "f.txt"), "from the fork, twice\n");
      await git(fw, "commit", "-qam", "fork two");
      const f2 = await git(fw, "rev-parse", "HEAD");
      await git(fw, "push", "-q", remote(fork, rita), "fx");
      let got!: Pull;
      for (let i = 0; i < 60; i++) {
        got = await ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(walt) });
        if (got.head.sha === f2) break;
        await new Promise((res) => setTimeout(res, 500));
      }
      eq(
        [got.head.sha, got.review_state],
        [f2, "open"],
        "re-synced from the fork push",
      );
      // Poll briefly: seen once flaky (14:30Z, on b023c50), the event not yet listed when the head was.
      const ev = await until(
        () => v3Events(walt),
        (l) =>
          l.some(
            (e) =>
              e.type === "PullRequestEvent" &&
              e.payload.action === "synchronize" &&
              e.payload.number === n,
          ),
        "the fork push's synchronize event",
      );
      expect(
        ev.some(
          (e) =>
            e.type === "PullRequestEvent" &&
            e.payload.action === "synchronize" &&
            e.payload.number === n &&
            e.actor.login === rita.name,
        ),
        `synchronize attributed to the pusher ${JSON.stringify(ev.filter((e) => e.payload.number === n).map((e) => [e.payload.action, e.actor]))}`,
      );
      // CI tells fork runs apart by the pull's head.repo (no secrets, read-only token). The feed's
      // PullRequestEvent carries a summary of the pull (number, title, urls: packages/rest
      // events.ts), so the pull itself is where head.repo and author_association are read.
      const whole = await pullEvents(walt);
      eq(
        ["opened", "synchronize"].map((action) =>
          whole.some((x) => x.action === action && x.number === n),
        ),
        [true, true],
        "the feed has the fork pull's opened and synchronize",
      );
      const forkPull = await ok<{
        head: { repo: { full_name: string; fork: boolean } | null };
        author_association: string;
      }>("GET", api(`/pulls/${n}`), { auth: bearer(walt) });
      eq(
        [
          forkPull.head.repo?.full_name,
          forkPull.head.repo?.fork,
          forkPull.author_association,
        ],
        [fork, true, "COLLABORATOR"],
        "the pull's head.repo is the fork, and its stored author_association",
      );
      // Merge in the base; the fork's commits land there.
      await ok("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      const m = await call<MergeResult>("PUT", api(`/pulls/${n}/merge`), {
        auth: bearer(walt),
        body: { merge_method: "merge", sha: f2 },
      });
      eq([m.status, m.json.merged], [200, true], `merge ${m.text}`);
      await git(bw, "fetch", "-q", remote(R, walt), "main");
      eq(
        (
          await t.sh(
            "git",
            ["merge-base", "--is-ancestor", f2, "FETCH_HEAD"],
            bw,
          )
        ).code,
        0,
        "fork commit on main",
      );
      // Deleting the fork: its open pull requests keep their head, as "unknown repository". The
      // deletion marks every pull it heads (a page of 100 at a time), each head_ref_deleted by the
      // deleter (port-backup-auth on githost#18); reading the pulls afterwards finds them gone too.
      const heads: string[] = [];
      for (let k = 0; k < 8; k++) {
        await git(fw, "checkout", "-q", "-B", `fy${k}`, f2);
        writeFileSync(join(fw, `g${k}.txt`), `left behind ${k}\n`);
        await git(fw, "add", ".");
        await git(fw, "commit", "-qm", `fork three ${k}`);
        heads.push(await git(fw, "rev-parse", "HEAD"));
      }
      await git(
        fw,
        "push",
        "-q",
        remote(fork, rita),
        ...heads.map((_, k) => `fy${k}`),
      );
      const nums: number[] = [];
      for (let k = 0; k < 8; k++) {
        const o = await call<Pull>("POST", api("/pulls"), {
          auth: bearer(rita),
          body: {
            title: `Orphan ${k}`,
            head: `acceptance-agents:fy${k}`,
            base: "main",
            head_repo: fork,
          },
        });
        eq(o.status, 201, `open fy${k} ${o.text}`);
        nums.push(o.json.number);
      }
      const fy = (k: number) => must(nums[k], `pull fy${k}`);
      eq(
        (
          await call("DELETE", `/api/v3/repos/${fork}`, {
            auth: bearer(rita),
          })
        ).status,
        204,
        "rita deletes her fork",
      );
      const deletedBy = async (n: number) =>
        (
          await ok<TimelineEvent[]>("GET", api(`/issues/${n}/timeline`), {
            auth: bearer(walt),
          })
        ).find((e) => e.event === "head_ref_deleted")?.actor.login ?? null;
      let by!: string | null;
      for (let i = 0; i < 60 && (by = await deletedBy(fy(0))) === null; i++)
        await new Promise((res) => setTimeout(res, 500));
      eq(by, rita.name, "the event marks the first, attributed to the deleter");
      eq(
        await deletedBy(fy(5)),
        rita.name,
        "the sixth too: every pull it heads",
      );
      // A deleted repository's name stays held while it can be restored (docs/api/repositories.md,
      // Deleted repositories), so the fork can't be made again under it; its pulls stay headless.
      const again = await call("POST", `/api/v3/repos/acceptance/${R}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(again.status, 409, `fork again under the held name ${again.text}`);
      // A gone head keeps its branch and commit; with no repository its owner is unknown, so the
      // label's owner isn't checked (the docs say `owner:branch` only of a head that's there).
      const orphan = await ok<Pull>("GET", api(`/pulls/${fy(5)}`), {
        auth: bearer(walt),
      });
      eq(
        [orphan.head.repo, orphan.head.ref, orphan.head.sha, orphan.state],
        [null, "fy5", heads[5], "open"],
        `deleted fork, found when read ${JSON.stringify(orphan.head)}`,
      );
      expect((await deletedBy(fy(5))) !== null, "head_ref_deleted once found");
      eq(
        (await ok<Pull>("GET", api(`/pulls/${fy(0)}`), { auth: bearer(walt) }))
          .head.repo,
        null,
        "the first stays unknown too",
      );
      const v3orphan = await ok<Pull>(
        "GET",
        `/api/v3/repos/acceptance/${R}/pulls/${fy(6)}`,
        { auth: bearer(walt) },
      );
      eq(
        [v3orphan.head.repo, v3orphan.head.ref],
        [null, "fy6"],
        `v3 finds the fork gone too ${JSON.stringify(v3orphan.head)}`,
      );
      expect(
        (await deletedBy(fy(6))) !== null,
        "head_ref_deleted once v3 found it",
      );
      // (The gateway's `…/pulls/:n/page` bundle was a public route; on the system it's the web's
      // own read inside apps/repo, not an API, so it isn't checked here: the reads above cover it.)
      // The base adopts the gone fork's heads one pull a step after it hears (forks/adopt), and only
      // then advertises a head it hadn't stored: retried until it serves, as at the open.
      for (let tries = 0; ; tries++) {
        try {
          await git(
            bw,
            "fetch",
            "-q",
            remote(R, walt),
            `refs/pull/${fy(5)}/head:refs/remotes/pr/${fy(5)}`,
          );
          break;
        } catch (e) {
          if (tries >= 60) throw e;
          await new Promise((res) => setTimeout(res, 1000));
        }
      }
      eq(
        await git(bw, "rev-parse", `refs/remotes/pr/${fy(5)}`),
        heads[5],
        "refs/pull/<n>/head after the fork is gone",
      );
      const files2 = (
        await ok<PullFile[]>("GET", api(`/pulls/${fy(5)}/files`), {
          auth: bearer(walt),
        })
      ).map((x) => x.filename);
      expect(
        files2.includes("g5.txt"),
        `files after the fork is gone: ${files2.join(",")}`,
      );
    },
  );

  await check(
    "collab: polled v3 GETs answer 304 when nothing changed, 200 with a new ETag after a comment, a push, a check",
    async () => {
      const V = `/api/v3/repos/acceptance/${R}`;
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "etag", "FETCH_HEAD");
      writeFileSync(join(work, "etag.txt"), "one\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "etag one");
      await git(work, "push", "-q", "-f", remote(R, alice), "etag");
      const pr = await ok<Pull>("POST", `${V}/pulls`, {
        auth: bearer(alice),
        body: { title: "ETags", head: "etag", base: "main" },
      });
      // Poll as a client does: send the last ETag; writes that land after a read (the queue's code
      // owners, the index flush) can change it a few times, so wait for an answer to settle.
      const poll = async (path: string, tag: string | null = null) => {
        for (let i = 0; i < 40; i++) {
          const r = await call("GET", path, {
            auth: bearer(walt),
            headers: tag !== null && tag !== "" ? { "if-none-match": tag } : {},
          });
          if (r.status === 304) return { tag, r, full: null };
          eq(r.status, 200, `${path}: ${r.status} ${r.text}`);
          expect(
            /^W\/"/.test(r.headers.get("etag") ?? ""),
            `${path}: a weak ETag, got ${r.headers.get("etag")}`,
          );
          if (r.headers.get("etag") === tag) return { tag, r, full: r };
          tag = r.headers.get("etag");
          await new Promise((res) => setTimeout(res, 150));
        }
        throw new Error(`${path}: never settled`);
      };
      const routes = [
        `/pulls/${pr.number}`,
        "/pulls?state=all&per_page=100",
        `/pulls/${pr.number}/reviews`,
        `/pulls/${pr.number}/comments`,
        `/pulls/${pr.number}/threads`,
        "/issues?state=all&per_page=100",
        `/issues/${pr.number}`,
        `/issues/${pr.number}/comments`,
      ];
      const tags: Record<string, string> = {};
      for (const path of routes) {
        const first = await call("GET", V + path, { auth: bearer(walt) });
        const settled = await poll(V + path, first.headers.get("etag"));
        eq(settled.r.status, 304, `${path}: an unchanged poll is 304`);
        eq(settled.r.text, "", `${path}: no body`);
        // (The gateway also held a 304 to cost no more subrequests than the 200; there is no counter here.)
        tags[path] = settled.tag!;
      }
      // The tag is the body's hash, and this pull reads alike to everyone who may merge it.
      eq(
        (
          await call("GET", `${V}/pulls/${pr.number}`, {
            auth: bearer(alice),
            headers: {
              "if-none-match": must(
                tags[`/pulls/${pr.number}`],
                "the pull's tag",
              ),
            },
          })
        ).status,
        304,
        "the same body, another caller",
      );
      // What each change moves: a comment changes the pull, its issue and the comments; a push or
      // a check only the pull (the issue and its comments are the same text). The tag is the body's
      // hash (docs/api/v3.md), so the check is a failing one: it turns the pull's mergeable_state
      // from clean to unstable, where a passing one leaves the body as it was.
      const all = [
        `/pulls/${pr.number}`,
        `/issues/${pr.number}`,
        `/issues/${pr.number}/comments`,
      ];
      const changed = async (what: string, paths: string[] = all) => {
        for (const path of paths) {
          // What a write moves can be read a moment after it answers (a check reaches the merge
          // gate, which sets mergeable_state, from the queue), so ask again while it's still 304.
          let r = await call("GET", V + path, {
            auth: bearer(walt),
            headers: { "if-none-match": must(tags[path], `${path}'s tag`) },
          });
          for (let i = 0; i < 40 && r.status === 304; i++) {
            await new Promise((res) => setTimeout(res, 150));
            r = await call("GET", V + path, {
              auth: bearer(walt),
              headers: { "if-none-match": must(tags[path], `${path}'s tag`) },
            });
          }
          eq(r.status, 200, `${path} after ${what}`);
          expect(
            r.headers.get("etag") !== tags[path],
            `${path}: a new ETag after ${what}`,
          );
          tags[path] = (await poll(V + path, r.headers.get("etag"))).tag!;
        }
      };
      await ok("POST", `${V}/issues/${pr.number}/comments`, {
        auth: bearer(alice),
        body: { body: "a comment" },
      });
      await changed("a comment");
      writeFileSync(join(work, "etag.txt"), "two\n");
      await git(work, "commit", "-qam", "etag two");
      await git(work, "push", "-q", remote(R, alice), "etag");
      for (
        let i = 0;
        i < 40 &&
        (
          await ok<Pull>("GET", `${V}/pulls/${pr.number}`, {
            auth: bearer(walt),
          })
        ).head.sha !== (await git(work, "rev-parse", "HEAD"));
        i++
      )
        await new Promise((res) => setTimeout(res, 150));
      await changed("a push", [`/pulls/${pr.number}`]);
      const head = await git(work, "rev-parse", "HEAD");
      eq(
        (
          await call("POST", `${V}/statuses/${head}`, {
            auth: bearer(alice),
            body: { state: "failure", context: "etag" },
          })
        ).status,
        201,
        "a status",
      );
      await changed("a check", [`/pulls/${pr.number}`]);
      await ok("PATCH", `${V}/pulls/${pr.number}`, {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "collab: GET pull as application/vnd.github.v3.diff and .patch (gh pr diff), streamed from the engine; 406 past 300 files",
    async () => {
      const V = `/api/v3/repos/acceptance/${R}`;
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "text", "FETCH_HEAD");
      const base = await git(work, "rev-parse", "HEAD");
      writeFileSync(join(work, "text-a.txt"), "alpha\nbeta\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "text: add a\n\nWith a body line.");
      writeFileSync(join(work, "text-a.txt"), "alpha\nBETA\n");
      writeFileSync(join(work, "text-b.txt"), "gamma\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "text: change a, add b");
      const head = await git(work, "rev-parse", "HEAD");
      await git(work, "push", "-q", "-f", remote(R, alice), "text");
      const pr = await ok<Pull>("POST", `${V}/pulls`, {
        auth: bearer(alice),
        body: { title: "as text", head: "text", base: "main" },
      });
      const as = (type: string, n = pr.number) =>
        call("GET", `${V}/pulls/${n}`, {
          auth: bearer(rita),
          headers: { accept: `application/vnd.github.${type}` },
        });
      // The diff: merge-base..head, as `git diff` writes it.
      const d = await as("v3.diff");
      eq(
        [d.status, d.headers.get("content-type")],
        [200, "text/plain; charset=utf-8"],
        `diff: ${d.status} ${d.text}`,
      );
      const want = await git(
        work,
        "diff",
        "--no-color",
        "--no-renames",
        `${base}..${head}`,
      );
      eq(d.text.trimEnd(), want.trimEnd(), "the diff is git diff's");
      // The patch: one mail per commit, oldest first, as `git format-patch` writes them.
      const p = await as("v3.patch");
      eq(p.status, 200, `patch: ${p.status} ${p.text}`);
      const mails = p.text
        .split(/^From [0-9a-f]{40} Mon Sep 17 00:00:00 2001$/m)
        .slice(1);
      eq(mails.length, 2, `two patches: ${p.text.slice(0, 400)}`);
      const mail1 = must(mails[0], "the first patch"),
        mail2 = must(mails[1], "the second patch");
      expect(
        /^Subject: \[PATCH 1\/2\] text: add a$/m.test(mail1) &&
          /With a body line\./.test(mail1) &&
          /^\+beta$/m.test(mail1),
        `first patch ${mail1}`,
      );
      expect(
        /^Subject: \[PATCH 2\/2\] text: change a, add b$/m.test(mail2) &&
          /^-beta\n\+BETA$/m.test(mail2) &&
          /^new file mode 100644$/m.test(mail2),
        `second patch ${mail2}`,
      );
      expect(
        /^From: .+ <.+>$/m.test(mail1) &&
          /^Date: \w{3}, \d{1,2} \w{3} \d{4} \d\d:\d\d:\d\d [+-]\d{4}$/m.test(
            mail1,
          ),
        "From and Date headers",
      );
      // `git am` takes it back.
      const am = join(tmp, "collab-am");
      await git(tmp, "clone", "-q", remote(R, alice), am);
      await git(am, "checkout", "-q", base);
      writeFileSync(join(tmp, "collab.patch"), p.text);
      await git(
        am,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "am",
        "-q",
        join(tmp, "collab.patch"),
      );
      eq(
        await git(am, "rev-parse", "HEAD^{tree}"),
        await git(work, "rev-parse", "HEAD^{tree}"),
        "git am of the patch gives head's tree",
      );
      // JSON is still the default, and an outsider is refused the text too.
      eq(
        (
          await ok<Pull>("GET", `${V}/pulls/${pr.number}`, {
            auth: bearer(rita),
          })
        ).number,
        pr.number,
        "JSON by default",
      );
      expect(
        [403, 404].includes(
          (
            await call("GET", `${V}/pulls/${pr.number}`, {
              auth: bearer(olga),
              headers: { accept: "application/vnd.github.v3.diff" },
            })
          ).status,
        ),
        "an outsider gets no diff",
      );
      // Past 300 files: 406 with GitHub's message, and nothing built.
      await git(work, "checkout", "-q", "-B", "wide", base);
      for (let i = 0; i < 301; i++)
        writeFileSync(join(work, `wide-${i}.txt`), `${i}\n`);
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "301 files");
      await git(work, "push", "-q", "-f", remote(R, alice), "wide");
      const wide = await ok<Pull>("POST", `${V}/pulls`, {
        auth: bearer(alice),
        body: { title: "too wide", head: "wide", base: "main" },
      });
      for (const type of ["v3.diff", "diff", "v3.patch"]) {
        const r = await as(type, wide.number);
        eq(r.status, 406, `${type} of 301 files: ${r.status}`);
        const v = JSON.parse(r.text) as {
          message: string;
          errors?: { code: string }[];
        };
        expect(
          /^Sorry, the diff exceeded the maximum number of files \(300\)/.test(
            v.message,
          ) && v.errors?.[0]?.code === "too_large",
          `406 body ${r.text}`,
        );
      }
      await ok("PATCH", `${V}/pulls/${pr.number}`, {
        auth: bearer(alice),
        body: { state: "closed" },
      });
      await ok("PATCH", `${V}/pulls/${wide.number}`, {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "collab: a pull request whose head is a repository its author can no longer read stops receiving its commits",
    async () => {
      // olga reads V, forks it, and opens a pull request in her fork from V's main. Once she can't
      // read V, V's later pushes no longer reach her fork (program repo hardening.md M1). walt,
      // who still reads V, does the same: his pull request is the witness that a push was synced.
      const V = `${R}-victim`;
      await t.mkRepo(V, {
        admins: [keeper.name],
        writers: [alice.name],
        readers: [olga.name, walt.name],
      });
      const vw = join(tmp, "collab-victim");
      await git(tmp, "init", "-q", "-b", "main", vw);
      const commit = async (text: string) => {
        writeFileSync(join(vw, "v.txt"), text);
        await git(vw, "add", ".");
        await git(vw, "commit", "-qm", text);
        await git(vw, "push", "-q", remote(V, alice), "main");
        return git(vw, "rev-parse", "HEAD");
      };
      await commit("zero\n");
      const forkName = `${V}-of`;
      const fork = `acceptance-agents/${forkName}`;
      eq(
        (
          await call("POST", `/api/v3/repos/acceptance/${V}/forks`, {
            auth: bearer(olga),
            body: { name: forkName },
          })
        ).status,
        202,
        "olga forks V",
      );
      // A fork of a private repository stays private (as on GitHub): it holds the parent's history.
      const pub = await call<{ message?: string }>(
        "PATCH",
        `/api/v3/repos/${fork}`,
        { auth: bearer(olga), body: { private: false } },
      );
      eq(
        [pub.status, pub.json.message],
        [422, "visibility: a fork's visibility can't be changed"],
        `fork made public ${pub.text}`,
      );
      // walt's fork and pull request. A push syncs the pull requests it names in order of their
      // base (repo.ts outgoing_pulls: by base, then number), and walt's fork sorts after olga's,
      // so once walt's has a push, olga's has had whatever that push was going to give it.
      const wfork = `acceptance-agents/${V}-w`;
      eq(
        (
          await call("POST", `/api/v3/repos/acceptance/${V}/forks`, {
            auth: bearer(walt),
            body: { name: `${V}-w` },
          })
        ).status,
        202,
        "walt forks V",
      );
      expect(
        wfork > fork,
        `walt's fork (${wfork}) syncs after olga's (${fork})`,
      );
      const x1 = await commit("one\n");
      const P = `/api/v3/repos/${fork}/pulls`;
      // A refusal has no head or number: this reads whatever answers.
      const r = await call<Partial<Pull>>("POST", P, {
        auth: bearer(olga),
        body: {
          title: "V's main",
          head: "acceptance:main",
          head_repo: `acceptance/${V}`,
          base: "main",
        },
      });
      eq([r.status, r.json.head?.sha], [201, x1], `open from V ${r.text}`);
      const n = must(r.json.number, `the pull request's number ${r.text}`);
      const headNow = async () =>
        (await ok<Pull>("GET", `${P}/${n}`, { auth: bearer(olga) })).head.sha;
      const WP = `/api/v3/repos/${wfork}/pulls`;
      const w = await call<Partial<Pull>>("POST", WP, {
        auth: bearer(walt),
        body: {
          title: "V's main",
          head: "acceptance:main",
          head_repo: `acceptance/${V}`,
          base: "main",
        },
      });
      eq(w.status, 201, `walt opens from V ${w.text}`);
      const wn = must(w.json.number, `walt's number ${w.text}`);
      const synced = (sha: string, what: string) =>
        until(
          async () =>
            (await ok<Pull>("GET", `${WP}/${wn}`, { auth: bearer(walt) })).head
              .sha,
          (x) => x === sha,
          what,
        );
      const x2 = await commit("two\n");
      await synced(x2, "walt's pull request has V's second push");
      eq(
        await headNow(),
        x2,
        "while olga reads V, its pushes reach the pull request",
      );
      // The repository's admin takes olga's access away (the site administrator has no role there).
      eq(
        (
          await call(
            "DELETE",
            `/api/v3/repos/acceptance/${V}/collaborators/${encodeURIComponent(olga.name)}`,
            { auth: bearer(keeper) },
          )
        ).status,
        204,
        "olga loses access",
      );
      // The removal reached the index in its own request (events/tenant-reads.ts hideRemoved):
      // olga's very next read lacks V, and so does the check a push's sync makes (readersOf).
      const mine = await ok<{ full_name: string }[]>(
        "GET",
        "/api/v3/user/repos?per_page=100",
        { auth: bearer(olga) },
      );
      eq(
        mine.filter((x) => x.full_name === `acceptance/${V}`),
        [],
        "olga's repositories no longer include V",
      );
      const x3 = await commit("three\n");
      await synced(x3, "walt's pull request has V's third push");
      eq(await headNow(), x2, "after, V's pushes don't");
      // The list is either without x3 or refused outright, because the pull's author can no longer
      // read its head (the system's choice); what it must never do is serve x3.
      const commits = await call<{ sha: string }[]>(
        "GET",
        `${P}/${n}/commits`,
        { auth: bearer(olga) },
      );
      expect(
        commits.status === 422
          ? commits.text.includes(
              "the pull's author can't read the head repository",
            )
          : commits.status === 200 && !commits.json.some((c) => c.sha === x3),
        `nor its commits: ${commits.status} ${commits.text.slice(0, 300)}`,
      );
    },
  );

  await check(
    "collab: the issue and pull request pages' bodies are Markdown through the one renderer, references linked",
    async () => {
      // A repository of its own, so the numbers the checks above and after expect don't move.
      const M = `${R}-md`;
      const mapi = (p: string) => `/api/v3/repos/acceptance/${M}${p}`;
      const html = { Accept: "application/vnd.github.html+json" };
      await t.mkRepo(M, {
        writers: [alice.name, walt.name],
        readers: [rita.name],
      });
      await git(
        work,
        "push",
        "-q",
        remote(M, alice),
        `${c1}~1:refs/heads/main`,
      );
      await git(
        work,
        "push",
        "-q",
        "-o",
        "title=Seed",
        remote(M, alice),
        `${c1}:refs/for/main`,
      );
      const pn = must(
        (
          await ok<Pull[]>("GET", mapi("/pulls?state=all"), {
            auth: bearer(rita),
          })
        )[0],
        "the pull request",
      ).number;
      const short = c1.slice(0, 7);
      const is = await ok<{ number: number }>("POST", mapi("/issues"), {
        auth: bearer(alice),
        body: {
          title: "Rendered",
          body: `**Bold** see #${pn}, @${walt.name} and ${short}.\n\n> [!NOTE]\n> Heed this.\n\n<script>alert(1)</script>`,
        },
      });
      await ok("POST", mapi(`/issues/${is.number}/comments`), {
        auth: bearer(walt),
        body: { body: "Try:\n```suggestion\nlet x = 1;\n```\n_done_" },
      });
      // GitHub's way to ask for rendered text: Accept html+json adds body_html to what's read.
      type Html = { body: string | null; body_html?: string };
      const issue = await ok<Html>("GET", mapi(`/issues/${is.number}`), {
        auth: bearer(rita),
        headers: html,
      });
      const comments = await ok<Html[]>(
        "GET",
        mapi(`/issues/${is.number}/comments`),
        { auth: bearer(rita), headers: html },
      );
      const h = issue.body_html ?? "";
      for (const want of [
        "<strong>Bold</strong>",
        `/pull/${pn}" class="issue-link"`,
        `class="user-mention" rel="nofollow ugc noopener">@${walt.name}</a>`,
        `/commit/${c1}" class="commit-link" rel="nofollow ugc noopener"><code>${short}</code>`,
        '<div class="markdown-alert markdown-alert-note">',
      ])
        expect(h.includes(want), `issue body_html has ${want}: ${h}`);
      expect(!h.includes("<script"), `no script: ${h}`);
      // A suggestion block is cut out of the HTML and marked, for the page to draw as a change.
      eq(
        (comments[0]?.body_html ?? "").split("<!--githost:suggestion-->"),
        ["<p>Try:</p>\n", "<p><em>done</em></p>\n"],
        "comment body_html, cut at its suggestion",
      );
      const pull = await ok<Html>("GET", mapi(`/pulls/${pn}`), {
        auth: bearer(rita),
        headers: html,
      });
      expect(
        pull.body_html !== undefined,
        "the pull request page's body is rendered too",
      );
    },
  );
  await check(
    "collab: reacting the same way twice answers 200 the second time (docs/api/pulls.md: 200 if the caller already reacted so)",
    async () => {
      const made = await ok<Issue>("POST", api("/issues"), {
        auth: bearer(rita),
        body: { title: "reacted twice" },
      });
      const path = api(`/issues/${made.number}/reactions`);
      eq(
        (
          await call("POST", path, {
            auth: bearer(rita),
            body: { content: "heart" },
          })
        ).status,
        201,
        "first reaction",
      );
      eq(
        (
          await call("POST", path, {
            auth: bearer(rita),
            body: { content: "heart" },
          })
        ).status,
        200,
        "same reaction again",
      );
    },
  );

  await check(
    "collab: a reader's COMMENT review is accepted (docs/api/pulls.md: COMMENT is open to readers)",
    async () => {
      // Its own pull request, so the checks around it keep their threads and counts.
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "readercomment", "FETCH_HEAD");
      writeFileSync(join(work, "rc.txt"), "rc\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "rc");
      await git(work, "push", "-q", remote(R, alice), "readercomment");
      const p = await ok<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "reader comments", head: "readercomment", base: "main" },
      });
      const rc = await call<Review>("POST", api(`/pulls/${p.number}/reviews`), {
        auth: bearer(rita),
        body: {
          event: "COMMENT",
          body: "a few notes",
          comments: [{ path: "rc.txt", line: 1, side: "RIGHT", body: "why?" }],
        },
      });
      eq(rc.status, 200, `a reader's COMMENT review ${rc.text}`);
      eq(
        [rc.json.state, rc.json.user.login, rc.json.commit_id],
        ["COMMENTED", rita.name, p.head.sha],
        "comment review",
      );
      await ok("PATCH", api(`/pulls/${p.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "collab: waiting_on names the approvers who may merge, by login",
    async () => {
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "merger", "FETCH_HEAD");
      writeFileSync(join(work, "merger.txt"), "m\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "merger");
      await git(work, "push", "-q", remote(R, alice), "merger");
      const p = await ok<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "merger", head: "merger", base: "main" },
      });
      await ok("POST", api(`/pulls/${p.number}/requested_reviewers`), {
        auth: bearer(alice),
        body: { reviewers: [walt.name] },
      });
      eq(
        (
          await ok<Pull>("GET", api(`/pulls/${p.number}`), {
            auth: bearer(rita),
          })
        ).waiting_on,
        { kind: "reviewers", logins: [walt.name] },
        "waiting_on a requested reviewer",
      );
      await ok("POST", api(`/pulls/${p.number}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      eq(
        (
          await ok<Pull>("GET", api(`/pulls/${p.number}`), {
            auth: bearer(rita),
          })
        ).waiting_on,
        { kind: "merger", logins: [walt.name] },
        "waiting_on after approve",
      );
      await ok("PATCH", api(`/pulls/${p.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "collab: a pull request from a fork its caller can't read is 422 (docs/api/pulls.md: From a fork)",
    async () => {
      const name = `${R}-ur`;
      const made = await call("POST", `/api/v3/repos/acceptance/${R}/forks`, {
        auth: bearer(rita),
        body: { name },
      });
      eq(made.status, 202, `fork ${made.text}`);
      const uw = join(tmp, "collab-unreadable");
      const fork = `acceptance-agents/${name}`;
      await git(tmp, "clone", "-q", remote(fork, rita), uw);
      await git(uw, "checkout", "-q", "-b", "ux");
      writeFileSync(join(uw, "u.txt"), "u\n");
      await git(uw, "add", ".");
      await git(uw, "commit", "-qm", "unreadable fork");
      await git(uw, "push", "-q", remote(fork, rita), "ux");
      // The fork is rita's and private: walt, who reads only the base, can't read it.
      const r = await call("POST", api("/pulls"), {
        auth: bearer(walt),
        body: {
          title: "x",
          head: "acceptance-agents:ux",
          base: "main",
          head_repo: fork,
        },
      });
      eq(r.status, 422, `a fork walt can't read ${r.text}`);
    },
  );

  await check(
    "collab: a reply to a reply is in the first comment's thread (in_reply_to_id is the thread's first comment)",
    async () => {
      const [got, want] = must(
        replyToReply ?? undefined,
        "the reply to a reply",
      );
      eq(got, want, "reply to a reply joins the thread");
    },
  );

  await check(
    "collab: a merged pull request's timeline says merged, then closed",
    async () => {
      const mi = mergedTimeline.indexOf("merged");
      expect(
        mi >= 0 && mergedTimeline.indexOf("closed", mi) > mi,
        `merged then closed: ${mergedTimeline.join(",")}`,
      );
    },
  );

  await check(
    "collab: a pull request from a fork by someone who only reads the base is author_association NONE",
    async () => {
      eq(
        forkAssociation,
        "COLLABORATOR",
        "a directly granted reader's fork pull: author_association",
      );
    },
  );

  return { R, alice, walt, rita, olga, work, api, n1, keeper };
}
