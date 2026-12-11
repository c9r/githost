// Delegation (docs/API.md "Delegation"; program projects/platform/notebooks/delegation.md):
// decisions offer approve, feedback and delegate; "let the asker decide" is one step; the final
// decider is held to the author rule whatever the chain (the author, its Bots, a Bot's owner),
// except where an admin set allow_delegated_self_approval for the base ref; no role is raised;
// standing rules delegate as asked and warn before they lapse; events reach notifications
// (reason "delegated"), webhooks and timelines; every route at its subrequest ceiling.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.mjs";

export async function run(t) {
  const { check, expect, eq, ok, call, git, tmp, mk, bearer, remote, R } = t;
  const lee = await mk("dl-lee", "human"); // writer, a person
  const kim = await mk("dl-kim", "human"); // writer, a person
  const bot1 = await mk("dl-bot1"); // writer, the PRs' author
  const bot2 = await mk("dl-bot2"); // writer
  const rdr = await mk("dl-rdr"); // reader
  const out = await mk("dl-out"); // outsider
  // A person and their own agent, both writers: the agent's PR can't be approved by its owner via delegation.
  const ana = await ok("POST", "/api/users", { body: { login: `dl-ana-${R}` } });
  const anaBotLogin = `dl-anabot-${R}`;
  await ok("POST", "/api/v3/user/agents", { auth: bearer(ana), body: { login: anaBotLogin } });
  const repo = `dl-${R}`;
  await ok("POST", "/api/repos", { body: { name: repo, writers: [lee.name, kim.name, bot1.name, bot2.name, ana.name, anaBotLogin], readers: [rdr.name] } });
  const minted = await ok("POST", `/api/v3/users/${anaBotLogin}/tokens`, {
    auth: bearer(ana),
    body: { name: "dl", permissions: { contents: "write", pull_requests: "write", issues: "write", metadata: "read" }, repositories: [`acceptance/${repo}`], expires_at: null },
  });
  const anaBot = { name: anaBotLogin, token: minted.token };
  const V = `/api/v3/repos/acceptance/${repo}`;
  const as = (a) => ({ auth: bearer(a) });
  const cost = (r) => Number(r.headers.get("x-githost-subrequests"));
  const doCost = (r) => Number(r.headers.get("x-githost-do-subrequests") ?? 0);
  const work = join(tmp, "dl");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(repo, bot1), "main", "main:agents/rel");
  let n = 0;
  const branch = async (who, base) => {
    const name = `f${++n}`;
    await git(work, "checkout", "-q", "-b", name, "main");
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", name);
    await git(work, "push", "-q", remote(repo, who), `${name}:${name}`);
    await git(work, "checkout", "-q", "main");
    return (await ok("POST", `${V}/pulls`, { ...as(who), body: { title: `PR ${name}`, head: name, base } })).number;
  };
  const ask = (who, body) => call("POST", `${V}/decisions`, { ...as(who), body });
  const act = (who, id, body) => call("POST", `${V}/decisions/${id}`, { ...as(who), body });
  const hooks = await receiver("dl-secret");
  await ok("POST", `${V}/hooks`, { body: { name: "web", events: ["decision", "decision_rule"], config: { url: hooks.url, content_type: "json", secret: "dl-secret" } } });

  const pr1 = await branch(bot1, "main");
  let d1;
  await check("delegation: an agent asks a person to decide a merge; the person sees approve/feedback/delegate, 'let the asker decide' first; ≤4 calls", async () => {
    const r = await ask(bot1, { kind: "merge", subject: pr1, asked_of: lee.name });
    eq(r.status, 201, `ask: ${r.text}`);
    d1 = r.json;
    eq([d1.kind, d1.state, d1.asked_by.login, d1.asked_of.login, d1.holder.login, d1.ref], ["merge", "open", bot1.name, lee.name, lee.name, "refs/heads/main"], "shape");
    expect(cost(r) <= 4 && doCost(r) <= 1, `ask cost ${cost(r)} + DO ${doCost(r)}`);
    const v = await ok("GET", `${V}/decisions/${d1.id}`, as(lee));
    eq([v.viewer.approve.allowed, v.viewer.approve.counts, v.viewer.feedback.allowed, v.viewer.delegate.allowed], [true, true, true, true], "viewer");
    eq(v.viewer.delegate.asker?.login, bot1.name, "the asker is offered");
    eq(v.viewer.delegate.suggested[0]?.login, bot1.name, "suggested: the asker first");
    eq((await ok("GET", `${V}/decisions/${d1.id}`, as(kim))).viewer.approve.allowed, false, "not kim's to make");
  });

  await check("delegation: GET decisions?for=@me lists the holder's open decisions, with a 304 on an unchanged poll; outsiders 404", async () => {
    const r = await call("GET", `${V}/decisions?for=@me`, as(lee));
    eq(r.status, 200, "status");
    expect(r.json.some((d) => d.id === d1.id), "listed for lee");
    expect(cost(r) <= 4, `list cost ${cost(r)}`);
    const tag = r.headers.get("etag");
    expect(tag, "etag");
    eq((await call("GET", `${V}/decisions?for=@me`, { ...as(lee), headers: { "if-none-match": tag } })).status, 304, "conditional");
    eq((await ok("GET", `${V}/decisions?for=@me`, as(kim))).length, 0, "nothing for kim");
    eq((await call("GET", `${V}/decisions`, as(out))).status, 404, "outsider");
  });

  await check("delegation: 'let the asker decide' sends it back to the author agent, whose approval is refused (no self-approval by delegation)", async () => {
    const r = await act(lee, d1.id, { action: "delegate", to: "@asker", note: "you know this code" });
    eq(r.status, 200, `delegate: ${r.text}`);
    eq([r.json.holder.login, r.json.chain.length, r.json.chain[0].from.login, r.json.chain[0].note], [bot1.name, 1, lee.name, "you know this code"], "chain");
    expect(cost(r) <= 4 && doCost(r) <= 1, `act cost ${cost(r)} + DO ${doCost(r)}`);
    const v = await ok("GET", `${V}/decisions/${d1.id}`, as(bot1));
    eq(v.viewer.approve.allowed, false, "the viewer says so");
    const a = await act(bot1, d1.id, { action: "approve" });
    eq(a.status, 403, `author approves: ${a.text}`);
    expect(/author/.test(a.json.message), a.json.message);
    eq((await act(lee, d1.id, { action: "approve" })).status, 403, "the delegator no longer holds it");
  });

  await check("delegation: a chain can't launder authorship: lee → bot2 → bot1 (the author), whose approval is refused; cycles and a 4th hop are refused", async () => {
    eq((await act(lee, d1.id, { action: "take_back" })).json.holder.login, lee.name, "taken back");
    eq((await act(lee, d1.id, { action: "delegate", to: bot2.name })).status, 200, "lee → bot2");
    eq((await act(bot2, d1.id, { action: "delegate", to: lee.name })).status, 422, "a cycle back to lee");
    const r = await act(bot2, d1.id, { action: "delegate", to: bot1.name });
    eq(r.status, 200, `bot2 → bot1: ${r.text}`);
    eq((await act(bot1, d1.id, { action: "approve" })).status, 403, "the final decider is the author");
    eq((await act(bot1, d1.id, { action: "delegate", to: kim.name })).status, 200, "bot1 → kim (3rd hop)");
    eq((await act(kim, d1.id, { action: "delegate", to: rdr.name })).status, 422, "a 4th hop");
  });

  await check("delegation: no role is raised: a reader delegate can't approve a merge; a writer delegate's approval counts and turns on auto-merge as them", async () => {
    const pr = await branch(bot1, "main");
    const d = (await ask(bot1, { kind: "merge", subject: pr, asked_of: kim.name })).json;
    eq((await act(kim, d.id, { action: "delegate", to: rdr.name })).status, 200, "to a reader");
    const v = await ok("GET", `${V}/decisions/${d.id}`, as(rdr));
    eq(v.viewer.approve.allowed, false, "viewer: reader can't");
    eq((await act(rdr, d.id, { action: "approve" })).status, 403, "reader approves a merge");
    // d1 is kim's now (bot1 → kim); kim approves: counts, attributed to kim, delegated by lee, bot2, bot1.
    const a = await act(kim, d1.id, { action: "approve", note: "ship it" });
    eq(a.status, 200, `kim approves: ${a.text}`);
    eq([a.json.state, a.json.decided_by.login, a.json.counts, a.json.self_approval, a.json.delegated_by.map((x) => x.login)], ["approved", kim.name, true, false, [lee.name, bot2.name, bot1.name]], "decided");
    const pull = await ok("GET", `${V}/pulls/${pr1}`, as(kim));
    expect(pull.auto_merge || pull.merged, `auto-merge on as kim: ${JSON.stringify(pull.auto_merge)}`);
    eq((await act(kim, d1.id, { action: "approve" })).status, 409, "already decided");
  });

  await check("delegation: allow_delegated_self_approval (admin, ref patterns) lets the author agent approve under delegation on agents/* only, marked self_approval", async () => {
    eq((await call("PUT", `${V}/decisions/settings`, { ...as(lee), body: { allow_delegated_self_approval: ["agents/*"] } })).status, 403, "a writer can't set it");
    const s = await ok("PUT", `${V}/decisions/settings`, { body: { allow_delegated_self_approval: ["agents/*"] } });
    eq(s.allow_delegated_self_approval, ["refs/heads/agents/*"], "set");
    const prA = await branch(bot1, "agents/rel");
    const dA = (await ask(bot1, { kind: "merge", subject: prA, asked_of: lee.name })).json;
    eq((await act(bot1, dA.id, { action: "approve" })).status, 403, "not delegated: still refused");
    await act(lee, dA.id, { action: "delegate", to: "@asker" });
    const a = await act(bot1, dA.id, { action: "approve" });
    eq(a.status, 200, `self-approval under delegation: ${a.text}`);
    eq([a.json.self_approval, a.json.counts], [true, true], "marked");
    // main isn't covered: still refused.
    const prM = await branch(bot1, "main");
    const dM = (await ask(bot1, { kind: "merge", subject: prM, asked_of: lee.name })).json;
    await act(lee, dM.id, { action: "delegate", to: "@asker" });
    eq((await act(bot1, dM.id, { action: "approve" })).status, 403, "main: refused");
    const ev = await hooks.next((h) => h.event === "decision" && h.payload?.decision?.id === dA.id && h.payload?.action === "decided", "decided webhook");
    eq([ev.payload.self_approval, ev.payload.actor_id > 0, ev.payload.on_behalf_of?.login], [true, true, lee.name], "audited in the event");
  });

  await check("delegation: a person can't approve their own agent's change by proxy, nor the agent its owner's", async () => {
    const pr = await branch(anaBot, "main");
    const d = (await ask(anaBot, { kind: "merge", subject: pr, asked_of: lee.name })).json;
    await act(lee, d.id, { action: "delegate", to: ana.name });
    const r = await call("POST", `${V}/decisions/${d.id}`, { auth: bearer(ana), body: { action: "approve" } });
    eq(r.status, 403, `the Bot's owner: ${r.text}`);
    expect(doCost(r) <= 1, `DO cost ${doCost(r)}`);
    const pr2 = await branch(bot2, "main");
    // Someone outside the author's side, delegated the same way, decides (feedback here).
    const d2 = (await ask(bot2, { kind: "merge", subject: pr2, asked_of: lee.name })).json;
    await act(lee, d2.id, { action: "delegate", to: kim.name });
    eq((await act(kim, d2.id, { action: "feedback", note: "split it" })).json.state, "feedback", "feedback");
  });

  await check("delegation: the delegate is notified with reason 'delegated'; the timeline shows the delegation", async () => {
    const pr = await branch(bot1, "main");
    const d = (await ask(bot1, { kind: "ask", subject: pr, asked_of: lee.name, question: "rename the module?" })).json;
    eq(d.kind, "ask", "ask");
    await act(lee, d.id, { action: "delegate", to: kim.name, note: "kim owns naming" });
    const t0 = Date.now();
    let got = null;
    while (Date.now() - t0 < 15000 && !got) {
      const ns = await ok("GET", "/api/v3/notifications?all=true", as(kim));
      got = ns.find((x) => x.reason === "delegated" && x.subject?.title === `PR f${n}`);
      if (!got) await new Promise((r) => setTimeout(r, 300));
    }
    expect(got, "kim's notification");
    const tl = await ok("GET", `${V}/issues/${pr}/timeline`, as(kim));
    expect(tl.some((e) => e.event === "decision_delegated"), `timeline: ${tl.map((e) => e.event).join(",")}`);
  });

  await check("delegation: standing rules delegate as asked (0 extra calls), say when they lapse, can be taken back, ≤20 per delegator", async () => {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const r = await call("POST", `${V}/decisions/rules`, { ...as(lee), body: { delegate: kim.name, kinds: ["merge"], refs: ["main"], expires_at: soon, note: "kim decides merges" } });
    eq(r.status, 201, `rule: ${r.text}`);
    eq([r.json.delegate.login, r.json.refs, r.json.expires_in_days, r.json.expiring], [kim.name, ["refs/heads/main"], 3, true], "rule shape");
    const pr = await branch(bot1, "main");
    const a = await ask(bot1, { kind: "merge", subject: pr, asked_of: lee.name });
    eq([a.json.holder.login, a.json.standing_rule, a.json.chain[0]?.standing_rule], [kim.name, r.json.id, r.json.id], "delegated by the rule");
    expect(doCost(a) <= 1, `DO cost ${doCost(a)}`);
    eq((await act(lee, a.json.id, { action: "take_back" })).json.holder.login, lee.name, "lee takes it back");
    // Lapsing within 7 days: the DO's alarm warns (decision_rule expiring) without anyone asking.
    const warn = await hooks.next((h) => h.event === "decision_rule" && h.payload?.action === "expiring" && h.payload?.rule?.id === r.json.id, "expiring webhook");
    eq(warn.payload.rule.expires_in_days, 3, "warned with days left");
    const listed = await ok("GET", `${V}/decisions/rules`, as(lee));
    eq(listed.map((x) => x.id), [r.json.id], "lee's rules");
    for (let i = 0; i < 19; i++) await ok("POST", `${V}/decisions/rules`, { ...as(lee), body: { delegate: kim.name, kinds: ["ask"], refs: [`x${i}`] } });
    eq((await call("POST", `${V}/decisions/rules`, { ...as(lee), body: { delegate: kim.name, kinds: ["ask"] } })).status, 422, "the 21st");
    eq((await call("DELETE", `${V}/decisions/rules/${r.json.id}`, as(kim))).status, 403, "not kim's rule");
    eq((await call("DELETE", `${V}/decisions/rules/${r.json.id}`, as(lee))).status, 204, "lee removes it");
  });

  // ---- step 2: review requests are decisions; delegating swaps requested reviewers ----
  const request = (who, pr, logins) => ok("POST", `${V}/pulls/${pr}/requested_reviewers`, { ...as(who), body: { reviewers: logins } });
  const reviewers = async (pr) => (await ok("GET", `${V}/pulls/${pr}/requested_reviewers`, as(lee))).users.map((u) => u.login);
  const reviewDecision = async (pr, holder) => (await ok("GET", `${V}/decisions?kind=review&subject=${pr}`, as(holder))).find((d) => d.holder.login === holder.name);

  await check("delegation: a review request is a decision; delegating it requests the delegate instead; their approval is a review delegated_by the requester's pick", async () => {
    const pr = await branch(bot1, "main");
    await request(bot1, pr, [lee.name]);
    const d = await reviewDecision(pr, lee);
    expect(d, "lee's review decision");
    eq([d.kind, d.asked_by.login, d.ref], ["review", bot1.name, "refs/heads/main"], "asked");
    const r = await act(lee, d.id, { action: "delegate", to: kim.name, note: "kim knows this" });
    eq(r.status, 200, `delegate: ${r.text}`);
    eq(await reviewers(pr), [kim.name], "kim requested, lee not");
    const a = await act(kim, d.id, { action: "approve", note: "LGTM" });
    eq(a.status, 200, `approve: ${a.text}`);
    const rv = (await ok("GET", `${V}/pulls/${pr}/reviews`, as(lee))).find((x) => x.user.login === kim.name);
    eq([rv?.state, rv?.body, rv?.delegated_by?.map((u) => u.login)], ["APPROVED", "LGTM", [lee.name]], "the review");
    const pull = await ok("GET", `${V}/pulls/${pr}`, as(lee));
    eq(pull.delegated_approvals?.map((x) => [x.user.login, x.delegated_by.map((u) => u.login)]), [[kim.name, [lee.name]]], "pull: delegated approvals");
    const tl = await ok("GET", `${V}/issues/${pr}/timeline`, as(lee));
    const ev = tl.find((e) => e.event === "decision_delegated");
    eq([ev?.decision?.delegated_to?.login, ev?.decision?.note, ev?.decision?.chain?.[0]?.from?.login], [kim.name, "kim knows this", lee.name], "timeline carries the delegation");
  });

  await check("delegation: a review delegated back to the author agent can't be approved; a reader delegate's approval is recorded as a comment that doesn't count", async () => {
    const pr = await branch(bot1, "main");
    await request(bot1, pr, [lee.name]);
    const d = await reviewDecision(pr, lee);
    await act(lee, d.id, { action: "delegate", to: "@asker" });
    expect(!(await reviewers(pr)).includes(bot1.name), "the author is never a requested reviewer");
    eq((await act(bot1, d.id, { action: "approve" })).status, 403, "author");
    await act(bot1, d.id, { action: "delegate", to: rdr.name });
    const v = await ok("GET", `${V}/decisions/${d.id}`, as(rdr));
    eq([v.viewer.approve.allowed, v.viewer.approve.counts], [true, false], "viewer says it won't count");
    const a = await act(rdr, d.id, { action: "approve" });
    eq([a.status, a.json.counts], [200, false], `reader: ${a.text}`);
    const rv = (await ok("GET", `${V}/pulls/${pr}/reviews`, as(lee))).find((x) => x.user.login === rdr.name);
    eq(rv?.state, "COMMENTED", "not an approval");
  });

  await check("delegation: reviewing directly answers the review decision; a standing review rule requests the delegate at once", async () => {
    const pr = await branch(bot1, "main");
    await request(bot1, pr, [kim.name]);
    const d = await reviewDecision(pr, kim);
    await ok("POST", `${V}/pulls/${pr}/reviews`, { ...as(kim), body: { event: "APPROVE", body: "ok" } });
    eq((await ok("GET", `${V}/decisions/${d.id}`, as(kim))).state, "approved", "settled by the review");
    const rule = await ok("POST", `${V}/decisions/rules`, { ...as(lee), body: { delegate: bot2.name, kinds: ["review"] } });
    const pr2 = await branch(bot1, "main");
    await request(bot1, pr2, [lee.name]);
    eq(await reviewers(pr2), [bot2.name], "bot2 requested under lee's rule");
    const d2 = (await ok("GET", `${V}/decisions?kind=review&subject=${pr2}`, as(lee)))[0];
    eq([d2.holder.login, d2.standing_rule], [bot2.name, rule.id], "decision delegated by the rule");
    await act(lee, d2.id, { action: "take_back" });
    eq(await reviewers(pr2), [lee.name], "taken back: lee requested again");
    await ok("DELETE", `${V}/decisions/rules/${rule.id}`, as(lee)).catch(() => {});
  });

  // ---- collab review of step 2: the author rule on every path, retarget, close, head binding, rules ----
  const anaAuth = { name: ana.name, token: ana.token };
  const protect = (pattern, count) =>
    ok("PUT", `${V}/branches/${encodeURIComponent(pattern)}/protection`, {
      body: { required_pull_request_reviews: { required_approving_review_count: count, dismiss_stale_reviews: true }, enforce_admins: false, required_status_checks: null, restrictions: null },
    });
  const unprotect = (pattern) => call("DELETE", `${V}/branches/${encodeURIComponent(pattern)}/protection`);

  await check("delegation: a direct review from the author's side is refused by canDecide (a Bot author's owner; a human author's Bot), and leaves the decision open", async () => {
    const pr = await branch(anaBot, "main");
    await request(anaBot, pr, [lee.name]);
    const d = await reviewDecision(pr, lee);
    await act(lee, d.id, { action: "delegate", to: ana.name });
    const r = await call("POST", `${V}/pulls/${pr}/reviews`, { auth: bearer(anaAuth), body: { event: "APPROVE" } });
    eq(r.status, 422, `owner's direct approve: ${r.text}`);
    eq((await ok("GET", `${V}/decisions/${d.id}`, as(lee))).state, "open", "decision still open");
    expect(!(await ok("GET", `${V}/pulls/${pr}/reviews`, as(lee))).some((x) => x.user.login === ana.name), "no review recorded");
    const pr2 = await branch(anaAuth, "main");
    eq((await call("POST", `${V}/pulls/${pr2}/reviews`, { auth: bearer(anaBot), body: { event: "APPROVE" } })).status, 422, "the human author's agent");
    eq((await call("POST", `${V}/pulls/${pr2}/reviews`, { auth: bearer(anaBot), body: { event: "REQUEST_CHANGES", body: "x" } })).status, 422, "nor requests changes");
    // And through /decisions: the human author's own agent, handed ana's merge decision.
    const dm = (await ask(anaAuth, { kind: "merge", subject: pr2, asked_of: lee.name })).json;
    await act(lee, dm.id, { action: "delegate", to: anaBot.name });
    eq((await act(anaBot, dm.id, { action: "approve" })).status, 403, "the author's Bot via /decisions");
  });

  await check("delegation: a self-approval under delegation counts only while the base matches allow_delegated_self_approval: retargeting to main needs a review again", async () => {
    await protect("main", 1);
    await protect("agents/*", 1);
    try {
      const pr = await branch(bot1, "agents/rel");
      await request(bot1, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      await act(lee, d.id, { action: "delegate", to: "@asker" });
      const a = await act(bot1, d.id, { action: "approve" });
      eq([a.status, a.json.self_approval], [200, true], `self-approve: ${a.text}`);
      const before = await ok("GET", `${V}/pulls/${pr}`, as(lee));
      expect(!(before.merge_blockers ?? []).some((b) => b.reason === "approval required"), `agents/rel counts it: ${JSON.stringify(before.merge_blockers)}`);
      await ok("PATCH", `${V}/pulls/${pr}`, { ...as(bot1), body: { base: "main" } });
      const after = await ok("GET", `${V}/pulls/${pr}`, as(lee));
      expect((after.merge_blockers ?? []).some((b) => b.reason === "approval required"), `main needs a review: ${JSON.stringify(after.merge_blockers)}`);
    } finally {
      await unprotect("agents/*");
    }
  });

  await check("delegation: an approved merge decision is for its head: a push turns auto-merge off and reopens the decision; nothing merges", async () => {
    // main is protected (1 review): the approved merge waits on the gate, so the push lands first.
    try {
      const pr = await branch(bot1, "main");
      const d = (await ask(bot1, { kind: "merge", subject: pr, asked_of: kim.name })).json;
      const a = await act(kim, d.id, { action: "approve" });
      eq(a.status, 200, `approve: ${a.text}`);
      expect((await ok("GET", `${V}/pulls/${pr}`, as(kim))).auto_merge, "auto-merge on");
      const name = `f${n}`;
      await git(work, "checkout", "-q", name);
      writeFileSync(join(work, `${name}-2.txt`), "more\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "more");
      await git(work, "push", "-q", remote(repo, bot1), `${name}:${name}`);
      await git(work, "checkout", "-q", "main");
      const pull = await ok("GET", `${V}/pulls/${pr}`, as(kim));
      eq([pull.auto_merge, pull.merged], [null, false], "auto-merge off, not merged");
      eq((await ok("GET", `${V}/decisions/${d.id}`, as(kim))).state, "open", "the decision is open again");
      const tl = await ok("GET", `${V}/issues/${pr}/timeline`, as(kim));
      expect(tl.some((e) => e.event === "auto_merge_disabled") && tl.some((e) => e.event === "decision_reopened"), `timeline: ${tl.map((e) => e.event).join(",")}`);
    } finally {
      await unprotect("main");
    }
  });

  await check("delegation: a Bot's self-approved merge (allowed on agents/*) doesn't merge once the PR is retargeted to main", async () => {
    await ok("PUT", `${V}/decisions/settings`, { body: { allow_delegated_self_approval: ["agents/*"] } });
    await protect("agents/*", 1); // holds the merge on agents/rel, so the retarget comes first
    try {
      const pr = await branch(anaAuth, "agents/rel");
      const d = (await ask(anaAuth, { kind: "merge", subject: pr, asked_of: lee.name })).json;
      await act(lee, d.id, { action: "delegate", to: anaBot.name });
      const a = await act(anaBot, d.id, { action: "approve" });
      eq([a.status, a.json.self_approval], [200, true], `the author's Bot, allowed on agents/*: ${a.text}`);
      expect((await ok("GET", `${V}/pulls/${pr}`, as(lee))).auto_merge, "auto-merge on");
      await ok("PATCH", `${V}/pulls/${pr}`, { auth: bearer(anaAuth), body: { base: "main" } });
      await new Promise((r) => setTimeout(r, 3000));
      eq((await ok("GET", `${V}/pulls/${pr}`, as(lee))).merged, false, "main isn't covered: not merged");
    } finally {
      await unprotect("agents/*");
    }
  });

  await check("delegation: closing a pull request withdraws its open decisions (taken_back); the delegate's list is empty", async () => {
    const pr = await branch(bot1, "main");
    await request(bot1, pr, [lee.name]);
    const d = await reviewDecision(pr, lee);
    await act(lee, d.id, { action: "delegate", to: bot2.name });
    expect((await ok("GET", `${V}/decisions?for=@me`, as(bot2))).some((x) => x.id === d.id), "bot2 holds it");
    await ok("PATCH", `${V}/pulls/${pr}`, { ...as(bot1), body: { state: "closed" } });
    expect(!(await ok("GET", `${V}/decisions?for=@me`, as(bot2))).some((x) => x.id === d.id), "gone from bot2's list");
    eq((await ok("GET", `${V}/decisions/${d.id}`, as(bot2))).state, "taken_back", "withdrawn");
    const ev = await hooks.next((h) => h.event === "decision" && h.payload?.action === "taken_back" && h.payload?.decision?.id === d.id, "taken_back webhook");
    eq(ev.payload.reason, "closed", "why");
    // Merging withdraws them too.
    const pr2 = await branch(bot1, "main");
    await request(bot1, pr2, [lee.name]);
    const d2 = await reviewDecision(pr2, lee);
    const m = await call("PUT", `${V}/pulls/${pr2}/merge`, { ...as(kim), body: { merge_method: "merge" } });
    eq(m.status, 200, `merge: ${m.text}`);
    eq((await ok("GET", `${V}/decisions/${d2.id}`, as(lee))).state, "taken_back", "withdrawn on merge");
    expect(!(await ok("GET", `${V}/decisions?for=@me`, as(lee))).some((x) => x.id === d2.id), "gone from lee's list");
  });

  await check("delegation: a standing rule never hands a decision to the author's side (skipped: the delegator stays requested) nor to someone who can't read (422)", async () => {
    const rule = await ok("POST", `${V}/decisions/rules`, { ...as(kim), body: { delegate: bot1.name, kinds: ["review"] } });
    const pr = await branch(bot1, "main");
    await request(bot2, pr, [kim.name]);
    eq(await reviewers(pr), [kim.name], "kim stays requested");
    eq((await reviewDecision(pr, kim))?.standing_rule ?? null, null, "not delegated by the rule");
    await ok("DELETE", `${V}/decisions/rules/${rule.id}`, as(kim));
    // A personal private repository: an outsider can't read it, so no rule can name them.
    const own = `dl-own-${R}`;
    await ok("POST", "/api/repos", { auth: bearer(anaAuth), body: { owner: ana.name, name: own, collaborators: [{ login: lee.name, role: "write" }] } });
    const r = await call("POST", `/api/v3/repos/${ana.name}/${own}/decisions/rules`, { auth: bearer(anaAuth), body: { delegate: out.name, kinds: ["merge"] } });
    eq(r.status, 422, `no read: ${r.text}`);
    eq((await call("POST", `/api/v3/repos/${ana.name}/${own}/decisions/rules`, { auth: bearer(anaAuth), body: { delegate: lee.name, kinds: ["merge"] } })).status, 201, "a collaborator is fine");
  });
  // ---- lead's decisions before landing step 2 ----
  await check("delegation: a self-approval counts toward the review count, never toward require_merger_approval: the self-approving Bot can't merge (405)", async () => {
    await ok("PUT", `${V}/branches/${encodeURIComponent("agents/*")}/protection`, {
      body: { required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true, require_merger_approval: true }, enforce_admins: false, required_status_checks: null, restrictions: null },
    });
    try {
      const pr = await branch(bot1, "agents/rel");
      await request(bot1, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      await act(lee, d.id, { action: "delegate", to: "@asker" });
      const a = await act(bot1, d.id, { action: "approve" });
      eq([a.status, a.json.self_approval], [200, true], `self-approve: ${a.text}`);
      const p = await ok("GET", `${V}/pulls/${pr}`, as(bot1));
      expect(!(p.merge_blockers ?? []).some((b) => b.reason === "approval required" && b.scope === "pull"), `the review count is met: ${JSON.stringify(p.merge_blockers)}`);
      const m = await call("PUT", `${V}/pulls/${pr}/merge`, { ...as(bot1), body: { merge_method: "merge" } });
      eq(m.status, 405, `bot1 merges its own: ${m.text}`);
      expect(m.text.includes("require_merger_approval"), `why: ${m.text}`);
      // The gate's reasons cite the chain (design: "the merge gate's reasons cite the chain").
      const mine = (await ok("GET", `${V}/pulls/${pr}`, as(bot1))).merge_blockers ?? [];
      expect(mine.some((b) => b.rule === "require_merger_approval" && b.hint.includes(`${bot1.name} (delegated by ${lee.name})`)), `merger hint cites the chain: ${JSON.stringify(mine)}`);
    } finally {
      await unprotect("agents/*");
    }
  });

  await check("delegation: a Bot delegate's approval keeps its owner: anaBot's self-approval of ana's change stops counting on retarget to main", async () => {
    await protect("main", 1);
    await protect("agents/*", 1);
    try {
      const pr = await branch(anaAuth, "agents/rel");
      await request(anaAuth, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      await act(lee, d.id, { action: "delegate", to: anaBot.name });
      const a = await act(anaBot, d.id, { action: "approve" });
      eq([a.status, a.json.self_approval], [200, true], `the author's Bot, allowed on agents/*: ${a.text}`);
      expect(!((await ok("GET", `${V}/pulls/${pr}`, as(lee))).merge_blockers ?? []).some((b) => b.reason === "approval required"), "counts on agents/rel");
      await ok("PATCH", `${V}/pulls/${pr}`, { auth: bearer(anaAuth), body: { base: "main" } });
      const after = await ok("GET", `${V}/pulls/${pr}`, as(lee));
      expect((after.merge_blockers ?? []).some((b) => b.reason === "approval required"), `by_owner kept, so main refuses it: ${JSON.stringify(after.merge_blockers)}`);
      expect(
        (after.merge_blockers ?? []).some((b) => b.hint.includes(`not counted on main: ${anaBot.name} (delegated by ${lee.name})`)),
        `the blocker cites the chain of the approval that doesn't count: ${JSON.stringify(after.merge_blockers)}`,
      );
    } finally {
      await unprotect("agents/*");
      await unprotect("main");
    }
  });

  await check("delegation: a push by someone without write access turns a decision's auto-merge off and opens the decision again", async () => {
    const own = `dl-am-${R}`;
    const full = `${ana.name}/${own}`;
    const PV = `/api/v3/repos/${full}`;
    await ok("POST", "/api/repos", { auth: bearer(anaAuth), body: { owner: ana.name, name: own, collaborators: [{ login: lee.name, role: "write" }, { login: kim.name, role: "read" }] } });
    const w = join(tmp, "dl-am");
    await git(tmp, "init", "-q", "-b", "main", w);
    writeFileSync(join(w, "a.txt"), "a\n");
    await git(w, "add", ".");
    await git(w, "commit", "-qm", "first");
    await git(w, "push", "-q", remote(full, anaAuth), "main");
    await ok("PUT", `${PV}/branches/main/protection`, {
      auth: bearer(anaAuth),
      body: { required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true }, enforce_admins: false, required_status_checks: null, restrictions: null },
    });
    const forkName = `${own}-kf`;
    const fork = `${kim.name}/${forkName}`;
    eq((await call("POST", `${PV}/forks`, { ...as(kim), body: { name: forkName } })).status, 202, "kim's fork");
    const fw = join(tmp, "dl-am-fork");
    await git(tmp, "clone", "-q", remote(fork, kim), fw);
    await git(fw, "checkout", "-q", "-b", "fx");
    writeFileSync(join(fw, "f.txt"), "one\n");
    await git(fw, "add", ".");
    await git(fw, "commit", "-qm", "one");
    await git(fw, "push", "-q", remote(fork, kim), "fx");
    const pr = (await ok("POST", `${PV}/pulls`, { ...as(kim), body: { title: "from kim's fork", head: `${kim.name}:fx`, base: "main", head_repo: fork } })).number;
    const d = (await call("POST", `${PV}/decisions`, { auth: bearer(anaAuth), body: { kind: "merge", subject: pr, asked_of: lee.name } })).json;
    const a = await call("POST", `${PV}/decisions/${d.id}`, { ...as(lee), body: { action: "approve" } });
    eq(a.status, 200, `approve: ${a.text}`);
    expect((await ok("GET", `${PV}/pulls/${pr}`, as(lee))).auto_merge, "auto-merge on (held by the review rule)");
    writeFileSync(join(fw, "f.txt"), "two\n");
    await git(fw, "commit", "-qam", "two");
    const f2 = await git(fw, "rev-parse", "HEAD");
    await git(fw, "push", "-q", remote(fork, kim), "fx");
    let p;
    for (let i = 0; i < 60; i++) {
      p = await ok("GET", `${PV}/pulls/${pr}`, as(lee));
      if (p.head.sha === f2) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    eq(p.head.sha, f2, "the fork push re-syncs the pull request");
    eq([p.auto_merge, p.merged], [null, false], "auto-merge off, not merged");
    eq((await ok("GET", `${PV}/decisions/${d.id}`, as(lee))).state, "open", "the decision is open again");
  });
  await check("delegation: decision events reach the index feed (/api/repos/:r/events?types=decision) with their chain", async () => {
    let f;
    for (let i = 0; i < 60; i++) {
      f = await ok("GET", `/api/repos/${repo}/events?types=decision&limit=1000`, as(lee));
      if ((f.events ?? []).some((e) => e.action === "delegated") && f.events.some((e) => e.action === "decided")) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    const evs = f.events ?? [];
    const del = evs.find((e) => e.action === "delegated" && (e.chain ?? e.decision?.chain)?.length);
    expect(del, `a delegated event in the feed: ${JSON.stringify(evs.slice(0, 3))}`);
    expect(evs.some((e) => e.action === "decided"), "a decided event in the feed");
  });
  await hooks.close?.();
}
