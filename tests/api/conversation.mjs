// The conversation as GitHub's: an @org/team mention notifies the team's members (reason
// team_mention, expanded by the notify consumer), and comment webhooks carry GitHub's `comment`
// and `issue` / `pull_request` objects (hooks/conversation.ts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.mjs";

export async function run(t) {
  const { check, expect, eq, ok, call, git, tmp, bearer, R } = t;
  const as = (u) => ({ auth: bearer(u) });
  const poll = async (f, okf, what) => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > 15_000) throw new Error(`${what}: not after 15 s: ${JSON.stringify(v).slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // An org with a team of two; a member off the team; a writer outside the org.
  const own = await ok("POST", "/api/users", { body: { login: `cv-own-${R}` } });
  const tm1 = await ok("POST", "/api/users", { body: { login: `cv-tm1-${R}` } });
  const tm2 = await ok("POST", "/api/users", { body: { login: `cv-tm2-${R}` } });
  const mem = await ok("POST", "/api/users", { body: { login: `cv-mem-${R}` } });
  const out = await ok("POST", "/api/users", { body: { login: `cv-out-${R}` } });
  const org = `cv-org-${R}`;
  await ok("POST", "/api/orgs", { ...as(own), body: { login: org, baseRole: "read" } });
  for (const u of [tm1, tm2, mem]) {
    await ok("PUT", `/api/orgs/${org}/members/${u.name}`, { ...as(own), body: { role: "member" } });
    await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, { ...as(u), body: { state: "active" } });
  }
  await ok("POST", `/api/v3/orgs/${org}/teams`, { ...as(own), body: { name: "Docs" } });
  for (const u of [tm1, tm2]) await ok("PUT", `/api/v3/orgs/${org}/teams/docs/memberships/${u.name}`, as(own));
  const made = await ok("POST", "/api/repos", { ...as(own), body: { owner: org, name: "conv" } });
  const V = `/api/v3/repos/${org}/conv`;
  const inv = await ok("PUT", `${V}/collaborators/${out.name}`, { ...as(own), body: { permission: "push" } });
  await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, as(out));

  const inbox = (u) => ok("GET", "/api/v3/notifications?all=true", as(u));
  let pr; // the webhook check's pull, reused below
  const threadOn = (n) => (l) => l.find((x) => x.repository.full_name === `${org}/conv` && x.subject.url?.endsWith(`/${n}`));

  await check("conversation: an @org/team mention notifies the team's members (team_mention), not the org or others", async () => {
    const issue = await ok("POST", `${V}/issues`, { ...as(own), body: { title: "Docs needed" } });
    await ok("POST", `${V}/issues/${issue.number}/comments`, { ...as(mem), body: { body: `@${org}/Docs could you take this?` } });
    for (const u of [tm1, tm2]) {
      const th = threadOn(issue.number)(await poll(() => inbox(u), threadOn(issue.number), `${u.name}'s inbox`));
      eq(th.reason, "team_mention", `${u.name}'s reason`);
    }
    // The author hears with their own reason, not as a team member; the commenter hears nothing of their own mention.
    expect(threadOn(issue.number)(await poll(() => inbox(own), threadOn(issue.number), "author's inbox")).reason !== "team_mention", "author keeps their reason");
    eq(threadOn(issue.number)(await inbox(mem)), undefined, "the commenter isn't notified");
  });

  await check("conversation: a team member also @mentioned by name keeps reason mention; an outsider's team mention reaches no one", async () => {
    const issue = await ok("POST", `${V}/issues`, { ...as(own), body: { title: "Second" } });
    await ok("POST", `${V}/issues/${issue.number}/comments`, { ...as(mem), body: { body: `@${tm1.name} and @${org}/docs` } });
    eq(threadOn(issue.number)(await poll(() => inbox(tm1), threadOn(issue.number), "tm1")).reason, "mention", "direct mention wins");
    eq(threadOn(issue.number)(await poll(() => inbox(tm2), threadOn(issue.number), "tm2")).reason, "team_mention", "team member");
    // A writer outside the org can't see the team: their mention notifies nobody on it.
    const other = await ok("POST", `${V}/issues`, { ...as(own), body: { title: "Third" } });
    await ok("POST", `${V}/issues/${other.number}/comments`, { ...as(out), body: { body: `@${org}/docs hello` } });
    // Wait until the author has the comment's notification, so the consumer has run.
    await poll(async () => threadOn(other.number)(await inbox(own))?.updated_at, (v) => !!v, "author notified of the outsider's comment");
    await new Promise((r) => setTimeout(r, 500));
    for (const u of [tm1, tm2]) eq(threadOn(other.number)(await inbox(u)), undefined, `${u.name} not notified by an outsider`);
  });

  await check("conversation: issue_comment and pull_request_review_comment webhooks carry GitHub's comment and issue / pull_request objects", async () => {
    const hooks = await receiver("cv-secret");
    try {
      await ok("POST", `${V}/hooks`, { ...as(own), body: { name: "web", events: ["issue_comment", "pull_request_review_comment"], config: { url: hooks.url, content_type: "json", secret: "cv-secret" } } });
      const issue = await ok("POST", `${V}/issues`, { ...as(own), body: { title: "Hooked", body: "the issue body" } });
      const c = await ok("POST", `${V}/issues/${issue.number}/comments`, { ...as(tm1), body: { body: "first words" } });
      const d = await hooks.next((x) => x.event === "issue_comment" && x.payload?.action === "created" && x.payload?.comment?.id === c.id, "issue_comment created");
      const p = d.payload;
      eq(d.signature, hooks.sign(d.body), "signed");
      eq([p.comment.body, p.comment.user.login, p.comment.html_url, p.comment.issue_url], [c.body, tm1.name, c.html_url, c.issue_url], "comment as REST shapes it");
      eq([p.issue.number, p.issue.title, p.issue.body, p.issue.user.login, p.issue.html_url, p.issue.pull_request], [issue.number, "Hooked", "the issue body", own.name, issue.html_url, undefined], "issue as REST shapes it");
      eq([p.repository.full_name, p.sender.login], [`${org}/conv`, tm1.name], "repository and sender");
      eq([p.body, p.number, p.title], [undefined, undefined, undefined], "no githost fields at the top");
      await ok("PATCH", `${V}/issues/comments/${c.id}`, { ...as(tm1), body: { body: "second words" } });
      const e = (await hooks.next((x) => x.event === "issue_comment" && x.payload?.action === "edited", "issue_comment edited")).payload;
      eq([e.comment.body, e.changes.body.from], ["second words", "first words"], "edited: new body, changes.from");
      await ok("DELETE", `${V}/issues/comments/${c.id}`, as(tm1));
      const x = (await hooks.next((x) => x.event === "issue_comment" && x.payload?.action === "deleted", "issue_comment deleted")).payload;
      eq([x.comment.id, x.comment.body, x.issue.number], [c.id, "second words", issue.number], "deleted: the comment as it was");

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
      pr = await ok("POST", `${V}/pulls`, { ...as(own), body: { title: "Change two", head: "topic", base: "main", body: "please" } });
      const pc = await ok("POST", `${V}/issues/${pr.number}/comments`, { ...as(tm2), body: { body: "on the pull" } });
      const pi = (await hooks.next((x) => x.event === "issue_comment" && x.payload?.comment?.id === pc.id, "issue_comment on a pull")).payload;
      eq([pi.issue.number, pi.issue.pull_request?.html_url], [pr.number, pr.html_url], "issue.pull_request links the pull");
      const lc = await ok("POST", `${V}/pulls/${pr.number}/comments`, { ...as(tm2), body: { body: "why caps?", path: "a.txt", line: 2, side: "RIGHT", commit_id: pr.head.sha } });
      const r = (await hooks.next((x) => x.event === "pull_request_review_comment" && x.payload?.comment?.id === lc.id, "pull_request_review_comment")).payload;
      eq([r.action, r.comment.body, r.comment.path, r.comment.line, r.comment.commit_id, r.comment.user.login, r.comment.html_url], ["created", "why caps?", "a.txt", 2, pr.head.sha, tm2.name, lc.html_url], "review comment as REST shapes it");
      eq([r.pull_request.number, r.pull_request.title, r.pull_request.head.sha, r.pull_request.base.ref, r.pull_request.user.login, r.pull_request.html_url], [pr.number, "Change two", pr.head.sha, "main", own.name, pr.html_url], "pull_request as REST shapes it");
      eq([r.issue, r.path, r.line], [undefined, undefined, undefined], "no issue, no githost fields at the top");
    } finally {
      await hooks.close();
    }
  });

  await check("conversation: a Bot's comments, reviews and review comments name its owner (user.agent_owner); people's don't", async () => {
    const botLogin = `cv-tm1bot-${R}`;
    await ok("POST", "/api/v3/user/agents", { ...as(tm1), body: { login: botLogin } });
    // Invited (tm1 owns it, not the inviter or the org); tm1 accepts for it.
    const inv = await ok("PUT", `${V}/collaborators/${botLogin}`, { ...as(own), body: { permission: "push" } });
    await ok("PATCH", `/api/v3/users/${botLogin}/repository_invitations/${inv.id}`, as(tm1));
    // tm1 writes too: an agent does at most what its person can (V2), and the bot pushes below.
    const inv1 = await ok("PUT", `${V}/collaborators/${tm1.name}`, { ...as(own), body: { permission: "push" } });
    if (inv1?.id) await ok("PATCH", `/api/v3/user/repository_invitations/${inv1.id}`, as(tm1));
    const minted = await ok("POST", `/api/v3/users/${botLogin}/tokens`, {
      ...as(tm1),
      body: { name: "cv", permissions: { contents: "write", pull_requests: "write", issues: "write", metadata: "read" }, repositories: [`${org}/conv`], expires_at: null },
    });
    const bot = { name: botLogin, token: minted.token };
    // agent_owner is {login, type}: tm1 is a person.
    const O = { login: tm1.name, type: "User" };
    const c = await ok("POST", `${V}/issues/${pr.number}/comments`, { ...as(bot), body: { body: "from the bot" } });
    eq([c.user.login, c.user.type, c.user.agent_owner], [botLogin, "Bot", O], "comment as posted");
    const lc = await ok("POST", `${V}/pulls/${pr.number}/comments`, { ...as(bot), body: { body: "a line", path: "a.txt", line: 2, side: "RIGHT", commit_id: pr.head.sha } });
    eq(lc.user.agent_owner, O, "review comment as posted");
    const rv = await ok("POST", `${V}/pulls/${pr.number}/reviews`, { ...as(bot), body: { event: "COMMENT", body: "looked" } });
    eq(rv.user.agent_owner, O, "review as posted");
    // Read back: lists carry it too; a person's comment has no agent_owner.
    const list = await ok("GET", `${V}/issues/${pr.number}/comments`, as(own));
    const mine = list.find((x) => x.id === c.id), theirs = list.find((x) => x.user.login === tm2.name);
    eq([mine.user.agent_owner, "agent_owner" in theirs.user], [O, false], "issue comments list");
    eq((await ok("GET", `${V}/pulls/${pr.number}/comments`, as(own))).find((x) => x.id === lc.id).user.agent_owner, O, "review comments list");
    eq((await ok("GET", `${V}/pulls/${pr.number}/reviews`, as(own))).find((x) => x.id === rv.id).user.agent_owner, O, "reviews list");
    // An issue the bot opens names its owner too: as posted, read back, and in search results.
    const is = await ok("POST", `${V}/issues`, { ...as(bot), body: { title: `bot opened ${R}` } });
    eq([is.user.login, is.user.type, is.user.agent_owner], [botLogin, "Bot", O], "issue as posted");
    eq((await ok("GET", `${V}/issues/${is.number}`, as(own))).user.agent_owner, O, "issue read back");
    const found = await ok("GET", `/api/v3/search/issues?q=${encodeURIComponent(`repo:${org}/conv opened ${R}`)}`, as(own));
    const hit = found.items.find((x) => x.number === is.number);
    eq([hit?.user.type, hit?.user.agent_owner], ["Bot", O], "search item");
    eq("agent_owner" in (await ok("GET", `${V}/pulls/${pr.number}`, as(own))).user, false, "a person's pull request: none");
    // A pull request the bot opens by pushing to refs/for: the push path's actor carries the owner too.
    const work = join(tmp, "cv");
    await git(work, "checkout", "-q", "-b", "bot-change", "main");
    writeFileSync(join(work, "b.txt"), "from the bot\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "bot change");
    const u = new URL(made.url);
    await git(work, "push", "-q", `http://${botLogin}:${encodeURIComponent(bot.token)}@127.0.0.1:${u.port}${u.pathname}`, "HEAD:refs/for/main%topic=bot-change");
    const pulls = await ok("GET", `${V}/pulls?state=open&per_page=100`, as(own));
    const bp = pulls.find((x) => x.user.login === botLogin);
    eq([bp?.user.type, bp?.user.agent_owner], ["Bot", O], "pull request opened through refs/for");
  });
}
