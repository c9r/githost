// The conversation as GitHub's: an @org/team mention notifies the team's members (reason
// team_mention, expanded by the notify consumer), and comment webhooks carry GitHub's `comment`
// and `issue` / `pull_request` objects (hooks/conversation.ts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import type { Delivery } from "./hookserver.ts";
import type { Helpers } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

interface User {
  name: string;
  token: string;
}
interface Author {
  login: string;
  type: string;
  agent_owner?: { login: string; type: string };
}
interface Comment {
  id: number;
  body: string;
  html_url: string;
  issue_url: string;
  user: Author;
}
interface Issue {
  number: number;
  title: string;
  body: string;
  html_url: string;
  user: Author;
  pull_request?: { html_url: string };
}
interface Pull {
  number: number;
  title: string;
  html_url: string;
  head: { sha: string };
  base: { ref: string };
  user: Author;
}
interface ReviewComment extends Comment {
  path: string;
  line: number;
  commit_id: string;
}
interface Review {
  id: number;
  user: Author;
}
interface Thread {
  reason: string;
  repository: { full_name: string };
  subject: { url: string };
}
/** The body of a comment webhook: GitHub's `comment` and `issue` / `pull_request` objects. */
interface CommentHook {
  action: string;
  comment: ReviewComment;
  issue: Issue;
  pull_request: Pull;
  repository: { full_name: string };
  sender: { login: string };
  changes: { body: { from: string } };
  // None of these are GitHub's, and none are at the top.
  body?: unknown;
  number?: unknown;
  title?: unknown;
  path?: unknown;
  line?: unknown;
}
const hook = (d: Delivery) => d.payload as CommentHook | null;
/** A delivery of any event, which has the fields of its own event only: whatever it lacks is absent. */
const peek = (d: Delivery): Partial<CommentHook> | null => d.payload;

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, git, tmp, bearer, R } = t;
  const as = (u: { token: string }) => ({ auth: bearer(u) });
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
  ) => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      // Notifications and hooks come through queues a loaded gate shares with every suite, and notify
      // may hold one while the index catches up (waits.ts).
      if (Date.now() - t0 > NOTIFIED_MS)
        throw new Error(
          `${what}: not after ${NOTIFIED_MS / 1000} s: ${JSON.stringify(v).slice(0, 300)}`,
        );
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // An org with a team of two; a member off the team; a writer outside the org.
  const own = await ok<User>("POST", "/api/users", {
    body: { login: `cv-own-${R}` },
  });
  const tm1 = await ok<User>("POST", "/api/users", {
    body: { login: `cv-tm1-${R}` },
  });
  const tm2 = await ok<User>("POST", "/api/users", {
    body: { login: `cv-tm2-${R}` },
  });
  const mem = await ok<User>("POST", "/api/users", {
    body: { login: `cv-mem-${R}` },
  });
  const out = await ok<User>("POST", "/api/users", {
    body: { login: `cv-out-${R}` },
  });
  const org = `cv-org-${R}`;
  await ok("POST", "/api/orgs", {
    ...as(own),
    body: { login: org, baseRole: "read" },
  });
  for (const u of [tm1, tm2, mem]) {
    await ok("PUT", `/api/orgs/${org}/members/${u.name}`, {
      ...as(own),
      body: { role: "member" },
    });
    await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      ...as(u),
      body: { state: "active" },
    });
  }
  await ok("POST", `/api/v3/orgs/${org}/teams`, {
    ...as(own),
    body: { name: "Docs" },
  });
  for (const u of [tm1, tm2])
    await ok(
      "PUT",
      `/api/v3/orgs/${org}/teams/docs/memberships/${u.name}`,
      as(own),
    );
  const made = await ok<{ url: string }>("POST", "/api/repos", {
    ...as(own),
    body: { owner: org, name: "conv" },
  });
  const V = `/api/v3/repos/${org}/conv`;
  const inv = await ok<{ id: number }>(
    "PUT",
    `${V}/collaborators/${out.name}`,
    { ...as(own), body: { permission: "push" } },
  );
  await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, as(out));

  const inbox = (u: { token: string }) =>
    ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(u));
  let pr: Pull; // the webhook check's pull, reused below
  const threadOn = (n: number) => (l: Thread[]) =>
    l.find(
      (x) =>
        x.repository.full_name === `${org}/conv` &&
        x.subject.url.endsWith(`/${n}`),
    );
  const hasThread = (n: number) => (l: Thread[]) =>
    threadOn(n)(l) !== undefined;

  await check(
    "conversation: an @org/team mention notifies the team's members (team_mention), not the org or others",
    async () => {
      const issue = await ok<Issue>("POST", `${V}/issues`, {
        ...as(own),
        body: { title: "Docs needed" },
      });
      await ok("POST", `${V}/issues/${issue.number}/comments`, {
        ...as(mem),
        body: { body: `@${org}/Docs could you take this?` },
      });
      for (const u of [tm1, tm2]) {
        const th = threadOn(issue.number)(
          await poll(
            () => inbox(u),
            hasThread(issue.number),
            `${u.name}'s inbox`,
          ),
        );
        eq(th!.reason, "team_mention", `${u.name}'s reason`);
      }
      // The author hears with their own reason, not as a team member; the commenter hears nothing of their own mention.
      expect(
        threadOn(issue.number)(
          await poll(
            () => inbox(own),
            hasThread(issue.number),
            "author's inbox",
          ),
        )!.reason !== "team_mention",
        "author keeps their reason",
      );
      eq(
        threadOn(issue.number)(await inbox(mem)),
        undefined,
        "the commenter isn't notified",
      );
    },
  );

  await check(
    "conversation: a team member also @mentioned by name keeps reason mention; an outsider's team mention reaches no one",
    async () => {
      const issue = await ok<Issue>("POST", `${V}/issues`, {
        ...as(own),
        body: { title: "Second" },
      });
      await ok("POST", `${V}/issues/${issue.number}/comments`, {
        ...as(mem),
        body: { body: `@${tm1.name} and @${org}/docs` },
      });
      eq(
        threadOn(issue.number)(
          await poll(() => inbox(tm1), hasThread(issue.number), "tm1"),
        )!.reason,
        "mention",
        "direct mention wins",
      );
      eq(
        threadOn(issue.number)(
          await poll(() => inbox(tm2), hasThread(issue.number), "tm2"),
        )!.reason,
        "team_mention",
        "team member",
      );
      // A writer outside the org can't see the team: their mention notifies nobody on it.
      const other = await ok<Issue>("POST", `${V}/issues`, {
        ...as(own),
        body: { title: "Third" },
      });
      await ok("POST", `${V}/issues/${other.number}/comments`, {
        ...as(out),
        body: { body: `@${org}/docs hello` },
      });
      // Wait until the author has the comment's notification: the notify consumer chose the
      // event's recipients in one pass (events/notify.ts) and sent their deliveries together, so
      // a team member it had chosen would have had theirs sent with the author's (overlap.ts).
      await poll(
        () => inbox(own),
        hasThread(other.number),
        "author notified of the outsider's comment",
      );
      for (const u of [tm1, tm2])
        eq(
          threadOn(other.number)(await inbox(u)),
          undefined,
          `${u.name} not notified by an outsider`,
        );
    },
  );

  await check(
    "conversation: issue_comment and pull_request_review_comment webhooks carry GitHub's comment and issue / pull_request objects",
    async () => {
      const hooks = await receiver("cv-secret");
      try {
        await ok("POST", `${V}/hooks`, {
          ...as(own),
          body: {
            name: "web",
            events: ["issue_comment", "pull_request_review_comment"],
            config: {
              url: hooks.url,
              content_type: "json",
              secret: "cv-secret",
            },
          },
        });
        const issue = await ok<Issue>("POST", `${V}/issues`, {
          ...as(own),
          body: { title: "Hooked", body: "the issue body" },
        });
        const c = await ok<Comment>(
          "POST",
          `${V}/issues/${issue.number}/comments`,
          { ...as(tm1), body: { body: "first words" } },
        );
        const d = await hooks.next(
          (x) =>
            x.event === "issue_comment" &&
            peek(x)?.action === "created" &&
            peek(x)?.comment?.id === c.id,
          "issue_comment created",
        );
        const p = hook(d)!;
        eq(d.signature, hooks.sign(d.body), "signed");
        eq(
          [
            p.comment.body,
            p.comment.user.login,
            p.comment.html_url,
            p.comment.issue_url,
          ],
          [c.body, tm1.name, c.html_url, c.issue_url],
          "comment as REST shapes it",
        );
        eq(
          [
            p.issue.number,
            p.issue.title,
            p.issue.body,
            p.issue.user.login,
            p.issue.html_url,
            p.issue.pull_request,
          ],
          [
            issue.number,
            "Hooked",
            "the issue body",
            own.name,
            issue.html_url,
            undefined,
          ],
          "issue as REST shapes it",
        );
        eq(
          [p.repository.full_name, p.sender.login],
          [`${org}/conv`, tm1.name],
          "repository and sender",
        );
        eq(
          [p.body, p.number, p.title],
          [undefined, undefined, undefined],
          "no githost fields at the top",
        );
        await ok("PATCH", `${V}/issues/comments/${c.id}`, {
          ...as(tm1),
          body: { body: "second words" },
        });
        const e = hook(
          await hooks.next(
            (x) => x.event === "issue_comment" && peek(x)?.action === "edited",
            "issue_comment edited",
          ),
        )!;
        eq(
          [e.comment.body, e.changes.body.from],
          ["second words", "first words"],
          "edited: new body, changes.from",
        );
        await ok("DELETE", `${V}/issues/comments/${c.id}`, as(tm1));
        const x = hook(
          await hooks.next(
            (x) => x.event === "issue_comment" && peek(x)?.action === "deleted",
            "issue_comment deleted",
          ),
        )!;
        eq(
          [x.comment.id, x.comment.body, x.issue.number],
          [c.id, "second words", issue.number],
          "deleted: the comment as it was",
        );

        // A pull request: its conversation comment's `issue` links the pull; a line comment carries `pull_request`.
        const work = join(tmp, "cv");
        await git(tmp, "init", "-q", "-b", "main", work);
        await git(work, "config", "user.email", "cv@example.com");
        await git(work, "config", "user.name", "cv");
        writeFileSync(join(work, "a.txt"), "one\ntwo\n");
        await git(work, "add", ".");
        await git(work, "commit", "-qm", "one");
        const remote = `http://${own.name}:${encodeURIComponent(own.token)}@127.0.0.1:${new URL(made.url).port}${new URL(made.url).pathname}`;
        await git(work, "push", "-q", remote, "HEAD:refs/heads/main");
        writeFileSync(join(work, "a.txt"), "one\nTWO\n");
        await git(work, "commit", "-qam", "two");
        await git(work, "push", "-q", remote, "HEAD:refs/heads/topic");
        pr = await ok<Pull>("POST", `${V}/pulls`, {
          ...as(own),
          body: {
            title: "Change two",
            head: "topic",
            base: "main",
            body: "please",
          },
        });
        const pc = await ok<Comment>(
          "POST",
          `${V}/issues/${pr.number}/comments`,
          { ...as(tm2), body: { body: "on the pull" } },
        );
        const pi = hook(
          await hooks.next(
            (x) =>
              x.event === "issue_comment" && peek(x)?.comment?.id === pc.id,
            "issue_comment on a pull",
          ),
        )!;
        eq(
          [pi.issue.number, pi.issue.pull_request?.html_url],
          [pr.number, pr.html_url],
          "issue.pull_request links the pull",
        );
        const lc = await ok<ReviewComment>(
          "POST",
          `${V}/pulls/${pr.number}/comments`,
          {
            ...as(tm2),
            body: {
              body: "why caps?",
              path: "a.txt",
              line: 2,
              side: "RIGHT",
              commit_id: pr.head.sha,
            },
          },
        );
        const r = hook(
          await hooks.next(
            (x) =>
              x.event === "pull_request_review_comment" &&
              peek(x)?.comment?.id === lc.id,
            "pull_request_review_comment",
          ),
        )!;
        eq(
          [
            r.action,
            r.comment.body,
            r.comment.path,
            r.comment.line,
            r.comment.commit_id,
            r.comment.user.login,
            r.comment.html_url,
          ],
          [
            "created",
            "why caps?",
            "a.txt",
            2,
            pr.head.sha,
            tm2.name,
            lc.html_url,
          ],
          "review comment as REST shapes it",
        );
        eq(
          [
            r.pull_request.number,
            r.pull_request.title,
            r.pull_request.head.sha,
            r.pull_request.base.ref,
            r.pull_request.user.login,
            r.pull_request.html_url,
          ],
          [pr.number, "Change two", pr.head.sha, "main", own.name, pr.html_url],
          "pull_request as REST shapes it",
        );
        eq(
          [r.issue, r.path, r.line],
          [undefined, undefined, undefined],
          "no issue, no githost fields at the top",
        );
      } finally {
        await hooks.close();
      }
    },
  );

  await check(
    "conversation: a Bot's comments, reviews and review comments name its owner (user.agent_owner); people's don't",
    async () => {
      const botName = `cv-tm1bot-${R}`;
      const { login: botLogin } = await ok<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...as(tm1), body: { login: botName } },
      );
      eq(botLogin, `${tm1.name}/${botName}`, "the agent's full login");
      // Invited (tm1 owns it, not the inviter or the org); tm1 accepts for it.
      const inv = await ok<{ id: number }>(
        "PUT",
        `${V}/collaborators/${encodeURIComponent(botLogin)}`,
        { ...as(own), body: { permission: "push" } },
      );
      await ok(
        "PATCH",
        `/api/v3/users/${encodeURIComponent(botLogin)}/repository_invitations/${inv.id}`,
        as(tm1),
      );
      // tm1 writes too: an agent does at most what its person can (V2), and the bot pushes below.
      // 201 with the invitation to accept, or 204 (no body: null) when added at once.
      const inv1 = await ok<{ id: number } | null>(
        "PUT",
        `${V}/collaborators/${tm1.name}`,
        { ...as(own), body: { permission: "push" } },
      );
      if (inv1 !== null)
        await ok(
          "PATCH",
          `/api/v3/user/repository_invitations/${inv1.id}`,
          as(tm1),
        );
      const minted = await ok<{ token: string }>(
        "POST",
        `/api/v3/users/${encodeURIComponent(botLogin)}/tokens`,
        {
          ...as(tm1),
          body: {
            name: "cv",
            permissions: {
              contents: "write",
              pull_requests: "write",
              issues: "write",
              metadata: "read",
            },
            repositories: [`${org}/conv`],
            expires_at: null,
          },
        },
      );
      const bot = { name: botLogin, token: minted.token };
      // agent_owner is {login, type}: tm1 is a person.
      const O = { login: tm1.name, type: "User" };
      const c = await ok<Comment>("POST", `${V}/issues/${pr.number}/comments`, {
        ...as(bot),
        body: { body: "from the bot" },
      });
      eq(
        [c.user.login, c.user.type, c.user.agent_owner],
        [botLogin, "Bot", O],
        "comment as posted",
      );
      const lc = await ok<ReviewComment>(
        "POST",
        `${V}/pulls/${pr.number}/comments`,
        {
          ...as(bot),
          body: {
            body: "a line",
            path: "a.txt",
            line: 2,
            side: "RIGHT",
            commit_id: pr.head.sha,
          },
        },
      );
      eq(lc.user.agent_owner, O, "review comment as posted");
      const rv = await ok<Review>("POST", `${V}/pulls/${pr.number}/reviews`, {
        ...as(bot),
        body: { event: "COMMENT", body: "looked" },
      });
      eq(rv.user.agent_owner, O, "review as posted");
      // Read back: lists carry it too; a person's comment has no agent_owner.
      const list = await ok<Comment[]>(
        "GET",
        `${V}/issues/${pr.number}/comments`,
        as(own),
      );
      const mine = list.find((x) => x.id === c.id),
        theirs = list.find((x) => x.user.login === tm2.name);
      eq(
        [mine!.user.agent_owner, "agent_owner" in theirs!.user],
        [O, false],
        "issue comments list",
      );
      eq(
        (
          await ok<ReviewComment[]>(
            "GET",
            `${V}/pulls/${pr.number}/comments`,
            as(own),
          )
        ).find((x) => x.id === lc.id)!.user.agent_owner,
        O,
        "review comments list",
      );
      eq(
        (
          await ok<Review[]>("GET", `${V}/pulls/${pr.number}/reviews`, as(own))
        ).find((x) => x.id === rv.id)!.user.agent_owner,
        O,
        "reviews list",
      );
      // An issue the bot opens names its owner too: as posted, read back, and in search results.
      const is = await ok<Issue>("POST", `${V}/issues`, {
        ...as(bot),
        body: { title: `bot opened ${R}` },
      });
      eq(
        [is.user.login, is.user.type, is.user.agent_owner],
        [botLogin, "Bot", O],
        "issue as posted",
      );
      eq(
        (await ok<Issue>("GET", `${V}/issues/${is.number}`, as(own))).user
          .agent_owner,
        O,
        "issue read back",
      );
      const found = await ok<{ items: Issue[] }>(
        "GET",
        `/api/v3/search/issues?q=${encodeURIComponent(`repo:${org}/conv opened ${R}`)}`,
        as(own),
      );
      const hit = found.items.find((x) => x.number === is.number);
      eq([hit?.user.type, hit?.user.agent_owner], ["Bot", O], "search item");
      eq(
        "agent_owner" in
          (await ok<Pull>("GET", `${V}/pulls/${pr.number}`, as(own))).user,
        false,
        "a person's pull request: none",
      );
      // A pull request the bot opens by pushing to refs/for: the push path's actor carries the owner too.
      const work = join(tmp, "cv");
      await git(work, "checkout", "-q", "-b", "bot-change", "main");
      writeFileSync(join(work, "b.txt"), "from the bot\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "bot change");
      const u = new URL(made.url);
      await git(
        work,
        "push",
        "-q",
        `http://${botName}:${encodeURIComponent(bot.token)}@127.0.0.1:${u.port}${u.pathname}`,
        "HEAD:refs/for/main%topic=bot-change",
      );
      const pulls = await ok<Pull[]>(
        "GET",
        `${V}/pulls?state=open&per_page=100`,
        as(own),
      );
      const bp = pulls.find((x) => x.user.login === botLogin);
      eq(
        [bp?.user.type, bp?.user.agent_owner],
        ["Bot", O],
        "pull request opened through refs/for",
      );
    },
  );
}
