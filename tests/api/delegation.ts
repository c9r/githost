// Delegation (docs/api/record.md "Delegation"; program projects/platform/notebooks/delegation.md):
// decisions offer approve, feedback and delegate; "let the asker decide" is one step; the final
// decider is held to the author rule whatever the chain (the author and the author's own Bots;
// an agent's owner and its sibling agents may approve, and it counts); no role is raised;
// events reach notifications (reason "delegated"), webhooks and timelines; every route at its
// subrequest ceiling.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import type { Delivery } from "./hookserver.ts";
import { must } from "./types.ts";
import type { Helpers, Principal, Resp } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

interface Login {
  login: string;
}
interface Decision {
  id: number;
  kind: string;
  state: string;
  ref: string;
  message: string;
  asked_by: Login;
  asked_of: Login;
  holder: Login;
  decided_by: Login | null;
  counts: boolean;
  chain: { from: Login; note: string }[];
  delegated_by: Login[];
  viewer: {
    approve: { allowed: boolean; counts: boolean };
    feedback: { allowed: boolean };
    delegate: { allowed: boolean; asker?: Login; suggested: Login[] };
  };
}
interface Review {
  state: string;
  body: string;
  user: Login;
  delegated_by?: Login[];
}
interface MergeBlocker {
  reason: string;
  scope?: string;
  hint: string;
}
interface Pull {
  number: number;
  merged: boolean;
  /** GitHub's: who enabled auto-merge and how, or null when it's off. */
  auto_merge: object | null;
  head: { sha: string };
  merge_blockers?: MergeBlocker[];
  delegated_approvals?: { user: Login; delegated_by: Login[] }[];
}
interface TimelineEvent {
  event: string;
  decision?: {
    delegated_to?: Login;
    note?: string;
    chain?: { from?: Login }[];
  };
}
interface Notification {
  reason: string;
  subject?: { title: string };
}
interface FeedEvent {
  action: string;
  chain?: unknown[];
  decision?: { chain?: unknown[] };
}
/** The body of a "decision" webhook. */
interface DecisionHook {
  action?: string;
  actor_id: number;
  reason?: string;
  on_behalf_of?: Login;
  decision?: { id: number };
}
/** Who a call is made as: a token (and a name, where a git remote is made). */
type Actor = { name: string; token: string };
const hook = (h: Delivery) => h.payload as DecisionHook | null;

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, git, tmp, mk, bearer, remote, R } = t;
  const lee = await mk("dl-lee", "user"); // writer, a person
  const kim = await mk("dl-kim", "user"); // writer, a person
  const bot1 = await mk("dl-bot1"); // writer, the PRs' author
  const bot2 = await mk("dl-bot2"); // writer
  const rdr = await mk("dl-rdr"); // reader
  const out = await mk("dl-out"); // outsider
  // A person and their own agent, both writers: the person may approve the agent's PR; the agent can't approve the person's.
  const ana = await ok<{ name: string; token: string }>("POST", "/api/users", {
    body: { login: `dl-ana-${R}` },
  });
  const { login: anaBotLogin } = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { login: `dl-anabot-${R}` } },
  );
  const repo = `dl-${R}`;
  await ok("POST", "/api/repos", {
    body: {
      name: repo,
      writers: [
        lee.name,
        kim.name,
        bot1.name,
        bot2.name,
        ana.name,
        anaBotLogin,
      ],
      readers: [rdr.name],
    },
  });
  const minted = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${encodeURIComponent(anaBotLogin)}/tokens`,
    {
      auth: bearer(ana),
      body: {
        name: "dl",
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          metadata: "read",
        },
        repositories: [`acceptance/${repo}`],
        expires_at: null,
      },
    },
  );
  const anaBot = { name: anaBotLogin, token: minted.token };
  const V = `/api/v3/repos/acceptance/${repo}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const cost = (r: Resp) => Number(r.headers.get("x-githost-subrequests"));
  const doCost = (r: Resp) =>
    Number(r.headers.get("x-githost-do-subrequests") ?? 0);
  const work = join(tmp, "dl");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(repo, bot1), "main", "main:agents/rel");
  let n = 0;
  const branch = async (who: Actor, base: string) => {
    const name = `f${++n}`;
    await git(work, "checkout", "-q", "-b", name, "main");
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", name);
    // Basic for an owned agent ignores the username (and `owner/name` can't sit in a URL's userinfo).
    const basicName = who.name.slice(who.name.lastIndexOf("/") + 1);
    await git(
      work,
      "push",
      "-q",
      remote(repo, { name: basicName, token: who.token }),
      `${name}:${name}`,
    );
    await git(work, "checkout", "-q", "main");
    return (
      await ok<{ number: number }>("POST", `${V}/pulls`, {
        ...as(who),
        body: { title: `PR ${name}`, head: name, base },
      })
    ).number;
  };
  const ask = (who: Actor, body: unknown) =>
    call<Decision>("POST", `${V}/decisions`, { ...as(who), body });
  const act = (who: Actor, id: number, body: unknown) =>
    call<Decision>("POST", `${V}/decisions/${id}`, { ...as(who), body });
  const hooks = await receiver("dl-secret");
  await ok("POST", `${V}/hooks`, {
    body: {
      name: "web",
      events: ["decision"],
      config: { url: hooks.url, content_type: "json", secret: "dl-secret" },
    },
  });

  const pr1 = await branch(bot1, "main");
  let d1: Decision;
  await check(
    "delegation: an agent asks a person to decide a merge; the person sees approve/feedback/delegate, 'let the asker decide' first; ≤4 calls",
    async () => {
      const r = await ask(bot1, {
        kind: "merge",
        subject: pr1,
        asked_of: lee.name,
      });
      eq(r.status, 201, `ask: ${r.text}`);
      d1 = r.json;
      eq(
        [
          d1.kind,
          d1.state,
          d1.asked_by.login,
          d1.asked_of.login,
          d1.holder.login,
          d1.ref,
        ],
        ["merge", "open", bot1.name, lee.name, lee.name, "refs/heads/main"],
        "shape",
      );
      expect(
        cost(r) <= 4 && doCost(r) <= 1,
        `ask cost ${cost(r)} + DO ${doCost(r)}`,
      );
      const v = await ok<Decision>("GET", `${V}/decisions/${d1.id}`, as(lee));
      eq(
        [
          v.viewer.approve.allowed,
          v.viewer.approve.counts,
          v.viewer.feedback.allowed,
          v.viewer.delegate.allowed,
        ],
        [true, true, true, true],
        "viewer",
      );
      eq(v.viewer.delegate.asker?.login, bot1.name, "the asker is offered");
      eq(
        v.viewer.delegate.suggested[0]?.login,
        bot1.name,
        "suggested: the asker first",
      );
      eq(
        (await ok<Decision>("GET", `${V}/decisions/${d1.id}`, as(kim))).viewer
          .approve.allowed,
        false,
        "not kim's to make",
      );
    },
  );

  await check(
    "delegation: GET decisions?for=@me lists the holder's open decisions, with a 304 on an unchanged poll; outsiders 404",
    async () => {
      const r = await call<Decision[]>(
        "GET",
        `${V}/decisions?for=@me`,
        as(lee),
      );
      eq(r.status, 200, "status");
      expect(
        r.json.some((d: Decision) => d.id === d1.id),
        "listed for lee",
      );
      expect(cost(r) <= 4, `list cost ${cost(r)}`);
      const tag = r.headers.get("etag");
      expect(tag !== null && tag !== "", "etag");
      eq(
        (
          await call("GET", `${V}/decisions?for=@me`, {
            ...as(lee),
            headers: { "if-none-match": tag },
          })
        ).status,
        304,
        "conditional",
      );
      eq(
        (await ok<Decision[]>("GET", `${V}/decisions?for=@me`, as(kim))).length,
        0,
        "nothing for kim",
      );
      eq(
        (await call("GET", `${V}/decisions`, as(out))).status,
        404,
        "outsider",
      );
    },
  );

  await check(
    "delegation: 'let the asker decide' sends it back to the author agent, whose approval is refused (no self-approval by delegation)",
    async () => {
      const r = await act(lee, d1.id, {
        action: "delegate",
        to: "@asker",
        note: "you know this code",
      });
      eq(r.status, 200, `delegate: ${r.text}`);
      const link = must(r.json.chain[0], "chain[0]");
      eq(
        [r.json.holder.login, r.json.chain.length, link.from.login, link.note],
        [bot1.name, 1, lee.name, "you know this code"],
        "chain",
      );
      expect(
        cost(r) <= 4 && doCost(r) <= 1,
        `act cost ${cost(r)} + DO ${doCost(r)}`,
      );
      const v = await ok<Decision>("GET", `${V}/decisions/${d1.id}`, as(bot1));
      eq(v.viewer.approve.allowed, false, "the viewer says so");
      const a = await act(bot1, d1.id, { action: "approve" });
      eq(a.status, 403, `author approves: ${a.text}`);
      expect(/author/.test(a.json.message), a.json.message);
      eq(
        (await act(lee, d1.id, { action: "approve" })).status,
        403,
        "the delegator no longer holds it",
      );
    },
  );

  await check(
    "delegation: a chain can't launder authorship: lee → bot2 → bot1 (the author), whose approval is refused; cycles and a 4th hop are refused",
    async () => {
      eq(
        (await act(lee, d1.id, { action: "take_back" })).json.holder.login,
        lee.name,
        "taken back",
      );
      eq(
        (await act(lee, d1.id, { action: "delegate", to: bot2.name })).status,
        200,
        "lee → bot2",
      );
      eq(
        (await act(bot2, d1.id, { action: "delegate", to: lee.name })).status,
        422,
        "a cycle back to lee",
      );
      const r = await act(bot2, d1.id, { action: "delegate", to: bot1.name });
      eq(r.status, 200, `bot2 → bot1: ${r.text}`);
      eq(
        (await act(bot1, d1.id, { action: "approve" })).status,
        403,
        "the final decider is the author",
      );
      eq(
        (await act(bot1, d1.id, { action: "delegate", to: kim.name })).status,
        200,
        "bot1 → kim (3rd hop)",
      );
      eq(
        (await act(kim, d1.id, { action: "delegate", to: rdr.name })).status,
        422,
        "a 4th hop",
      );
    },
  );

  await check(
    "delegation: no role is raised: a reader delegate can't approve a merge; a writer delegate's approval counts and turns on auto-merge as them",
    async () => {
      const pr = await branch(bot1, "main");
      const d = (
        await ask(bot1, { kind: "merge", subject: pr, asked_of: kim.name })
      ).json;
      eq(
        (await act(kim, d.id, { action: "delegate", to: rdr.name })).status,
        200,
        "to a reader",
      );
      const v = await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(rdr));
      eq(v.viewer.approve.allowed, false, "viewer: reader can't");
      eq(
        (await act(rdr, d.id, { action: "approve" })).status,
        403,
        "reader approves a merge",
      );
      // A note past 2,000 characters is refused with the reason, not cut (and nothing is decided).
      const long = await act(kim, d1.id, {
        action: "approve",
        note: "n".repeat(2001),
      });
      eq(
        [long.status, long.text.includes("at most 2000 characters")],
        [422, true],
        `a long note: ${long.text.slice(0, 200)}`,
      );
      // d1 is kim's now (bot1 → kim); kim approves: counts, attributed to kim, delegated by lee, bot2, bot1.
      const a = await act(kim, d1.id, { action: "approve", note: "ship it" });
      eq(a.status, 200, `kim approves: ${a.text}`);
      eq(
        [
          a.json.state,
          a.json.decided_by?.login,
          a.json.counts,
          a.json.delegated_by.map((x: Login) => x.login),
        ],
        ["approved", kim.name, true, [lee.name, bot2.name, bot1.name]],
        "decided",
      );
      const ev = await hooks.next(
        (h) =>
          h.event === "decision" &&
          hook(h)?.decision?.id === d1.id &&
          hook(h)?.action === "decided",
        "decided webhook",
      );
      eq(
        [
          hook(ev)!.actor_id > 0,
          hook(ev)!.on_behalf_of?.login,
          "self_approval" in hook(ev)!,
        ],
        [true, lee.name, false],
        "attributed in the event",
      );
      const pull = await ok<Pull>("GET", `${V}/pulls/${pr1}`, as(kim));
      expect(
        pull.auto_merge !== null || pull.merged,
        `auto-merge on as kim: ${JSON.stringify(pull.auto_merge)}`,
      );
      eq(
        (await act(kim, d1.id, { action: "approve" })).status,
        409,
        "already decided",
      );
    },
  );

  await check(
    "delegation: no self-approval exception: a decision delegated back to the author agent is refused on agents/* too; no settings or rule routes",
    async () => {
      const prA = await branch(bot1, "agents/rel");
      const dA = (
        await ask(bot1, { kind: "merge", subject: prA, asked_of: lee.name })
      ).json;
      await act(lee, dA.id, { action: "delegate", to: "@asker" });
      eq(
        (await act(bot1, dA.id, { action: "approve" })).status,
        403,
        "the author agent on agents/*",
      );
      const probes: [string, string][] = [
        ["GET", "settings"],
        ["GET", "rules"],
        ["POST", "rules"],
      ];
      for (const [m, path] of probes)
        eq(
          (
            await call(m, `${V}/decisions/${path}`, {
              ...as(lee),
              body:
                m === "GET"
                  ? undefined
                  : { delegate: kim.name, kinds: ["merge"] },
            })
          ).status,
          404,
          `${m} decisions/${path}`,
        );
    },
  );

  await check(
    "delegation: a person approves their own agent's change (delegated) and it counts; the agent can't approve its owner's",
    async () => {
      const pr = await branch(anaBot, "main");
      const d = (
        await ask(anaBot, { kind: "merge", subject: pr, asked_of: lee.name })
      ).json;
      await act(lee, d.id, { action: "delegate", to: ana.name });
      const r = await call<Decision>("POST", `${V}/decisions/${d.id}`, {
        auth: bearer(ana),
        body: { action: "approve" },
      });
      eq(
        [r.status, r.json.counts, r.json.decided_by?.login],
        [200, true, ana.name],
        `the Bot's owner: ${r.text}`,
      );
      expect(doCost(r) <= 1, `DO cost ${doCost(r)}`);
      const pr2 = await branch(bot2, "main");
      // Someone outside the author's side, delegated the same way, decides (feedback here).
      const d2 = (
        await ask(bot2, { kind: "merge", subject: pr2, asked_of: lee.name })
      ).json;
      await act(lee, d2.id, { action: "delegate", to: kim.name });
      eq(
        (await act(kim, d2.id, { action: "feedback", note: "split it" })).json
          .state,
        "feedback",
        "feedback",
      );
    },
  );

  await check(
    "delegation: the delegate is notified with reason 'delegated'; the timeline shows the delegation",
    async () => {
      const pr = await branch(bot1, "main");
      const d = (
        await ask(bot1, {
          kind: "ask",
          subject: pr,
          asked_of: lee.name,
          question: "rename the module?",
        })
      ).json;
      eq(d.kind, "ask", "ask");
      await act(lee, d.id, {
        action: "delegate",
        to: kim.name,
        note: "kim owns naming",
      });
      // The notification is the event: it reaches kim through the events, notify and deliver
      // queues, which a loaded gate shares with every suite, and notify may hold it while the
      // index catches up. So the ceiling is notify's own bound and more (waits.ts), not 15 s.
      const t0 = Date.now();
      let got: Notification | undefined;
      while (Date.now() - t0 < NOTIFIED_MS && got === undefined) {
        const ns = await ok<Notification[]>(
          "GET",
          "/api/v3/notifications?all=true",
          as(kim),
        );
        got = ns.find(
          (x: Notification) =>
            x.reason === "delegated" && x.subject?.title === `PR f${n}`,
        );
        if (got === undefined) await new Promise((r) => setTimeout(r, 300));
      }
      expect(
        got !== undefined,
        `kim's notification, not after ${Date.now() - t0} ms`,
      );
      const tl = await ok<TimelineEvent[]>(
        "GET",
        `${V}/issues/${pr}/timeline`,
        as(kim),
      );
      expect(
        tl.some((e) => e.event === "decision_delegated"),
        `timeline: ${tl.map((e) => e.event).join(",")}`,
      );
    },
  );

  // ---- step 2: review requests are decisions; delegating swaps requested reviewers ----
  const request = (who: Actor, pr: number, logins: string[]) =>
    ok("POST", `${V}/pulls/${pr}/requested_reviewers`, {
      ...as(who),
      body: { reviewers: logins },
    });
  const reviewers = async (pr: number) =>
    (
      await ok<{ users: Login[] }>(
        "GET",
        `${V}/pulls/${pr}/requested_reviewers`,
        as(lee),
      )
    ).users.map((u) => u.login);
  const reviewDecision = async (pr: number, holder: Actor) =>
    must(
      (
        await ok<Decision[]>(
          "GET",
          `${V}/decisions?kind=review&subject=${pr}`,
          as(holder),
        )
      ).find((d) => d.holder.login === holder.name),
      `${holder.name}'s review decision`,
    );

  await check(
    "delegation: a review request is a decision; delegating it requests the delegate instead; their approval is a review delegated_by the requester's pick",
    async () => {
      const pr = await branch(bot1, "main");
      await request(bot1, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      eq(
        [d.kind, d.asked_by.login, d.ref],
        ["review", bot1.name, "refs/heads/main"],
        "asked",
      );
      const r = await act(lee, d.id, {
        action: "delegate",
        to: kim.name,
        note: "kim knows this",
      });
      eq(r.status, 200, `delegate: ${r.text}`);
      eq(await reviewers(pr), [kim.name], "kim requested, lee not");
      const a = await act(kim, d.id, { action: "approve", note: "LGTM" });
      eq(a.status, 200, `approve: ${a.text}`);
      const rv = (
        await ok<Review[]>("GET", `${V}/pulls/${pr}/reviews`, as(lee))
      ).find((x) => x.user.login === kim.name);
      eq(
        [rv?.state, rv?.body, rv?.delegated_by?.map((u: Login) => u.login)],
        ["APPROVED", "LGTM", [lee.name]],
        "the review",
      );
      // GraphQL says the same (gh reads reviews there).
      const g = await call<{
        data?: {
          repository: {
            pullRequest: {
              reviews: {
                nodes: {
                  author: Login;
                  state: string;
                  delegatedBy: Login[];
                }[];
              };
            };
          };
        };
        errors?: unknown;
      }>("POST", "/api/graphql", {
        ...as(lee),
        body: {
          query: `query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { pullRequest(number: $n) { reviews(first: 20) { nodes { author { login } state delegatedBy { login } } } } } }`,
          variables: { o: "acceptance", r: repo, n: pr },
        },
      });
      const gr = g.json.data?.repository.pullRequest.reviews.nodes.find(
        (x) => x.author.login === kim.name,
      );
      eq(
        [gr?.state, gr?.delegatedBy.map((u) => u.login), g.json.errors],
        ["APPROVED", [lee.name], undefined],
        `GraphQL review: ${g.text}`,
      );
      const pull = await ok<Pull>("GET", `${V}/pulls/${pr}`, as(lee));
      eq(
        pull.delegated_approvals?.map((x) => [
          x.user.login,
          x.delegated_by.map((u) => u.login),
        ]),
        [[kim.name, [lee.name]]],
        "pull: delegated approvals",
      );
      const tl = await ok<TimelineEvent[]>(
        "GET",
        `${V}/issues/${pr}/timeline`,
        as(lee),
      );
      const ev = tl.find((e) => e.event === "decision_delegated");
      eq(
        [
          ev?.decision?.delegated_to?.login,
          ev?.decision?.note,
          ev?.decision?.chain?.[0]?.from?.login,
        ],
        [kim.name, "kim knows this", lee.name],
        "timeline carries the delegation",
      );
    },
  );

  await check(
    "delegation: a review delegated back to the author agent can't be approved; a reader delegate's approval is recorded as a comment that doesn't count",
    async () => {
      const pr = await branch(bot1, "main");
      await request(bot1, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      await act(lee, d.id, { action: "delegate", to: "@asker" });
      expect(
        !(await reviewers(pr)).includes(bot1.name),
        "the author is never a requested reviewer",
      );
      eq((await act(bot1, d.id, { action: "approve" })).status, 403, "author");
      await act(bot1, d.id, { action: "delegate", to: rdr.name });
      const v = await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(rdr));
      eq(
        [v.viewer.approve.allowed, v.viewer.approve.counts],
        [true, false],
        "viewer says it won't count",
      );
      const a = await act(rdr, d.id, { action: "approve" });
      eq([a.status, a.json.counts], [200, false], `reader: ${a.text}`);
      const rv = (
        await ok<Review[]>("GET", `${V}/pulls/${pr}/reviews`, as(lee))
      ).find((x) => x.user.login === rdr.name);
      eq(rv?.state, "COMMENTED", "not an approval");
    },
  );

  await check(
    "delegation: reviewing directly answers the review decision; taking a delegated review back requests the delegator again",
    async () => {
      const pr = await branch(bot1, "main");
      await request(bot1, pr, [kim.name]);
      const d = await reviewDecision(pr, kim);
      await ok("POST", `${V}/pulls/${pr}/reviews`, {
        ...as(kim),
        body: { event: "APPROVE", body: "ok" },
      });
      eq(
        (await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(kim))).state,
        "approved",
        "settled by the review",
      );
      const pr2 = await branch(bot1, "main");
      await request(bot1, pr2, [lee.name]);
      const d2 = await reviewDecision(pr2, lee);
      await act(lee, d2.id, { action: "delegate", to: bot2.name });
      eq(await reviewers(pr2), [bot2.name], "bot2 requested");
      await act(lee, d2.id, { action: "take_back" });
      eq(await reviewers(pr2), [lee.name], "taken back: lee requested again");
    },
  );

  // ---- collab review of step 2: the author rule on every path, close, head binding ----
  const anaAuth = { name: ana.name, token: ana.token };
  const protect = (pattern: string, count: number) =>
    ok("PUT", `${V}/branches/${encodeURIComponent(pattern)}/protection`, {
      body: {
        required_pull_request_reviews: {
          required_approving_review_count: count,
          dismiss_stale_reviews: true,
        },
        enforce_admins: false,
        required_status_checks: null,
        restrictions: null,
      },
    });
  const unprotect = (pattern: string) =>
    call("DELETE", `${V}/branches/${encodeURIComponent(pattern)}/protection`);

  await check(
    "delegation: the author's own Bot is refused (direct review and /decisions) and the decision stays open; a Bot author's owner's and a sibling agent's direct approvals count toward required reviews",
    async () => {
      await protect("main", 1);
      // ana's own agent can't approve or request changes on ana's change, by any path.
      const pr2 = await branch(anaAuth, "main");
      await request(anaAuth, pr2, [lee.name]);
      const d = await reviewDecision(pr2, lee);
      await act(lee, d.id, { action: "delegate", to: anaBot.name });
      eq(
        (
          await call("POST", `${V}/pulls/${pr2}/reviews`, {
            auth: bearer(anaBot),
            body: { event: "APPROVE" },
          })
        ).status,
        422,
        "the human author's agent",
      );
      eq(
        (
          await call("POST", `${V}/pulls/${pr2}/reviews`, {
            auth: bearer(anaBot),
            body: { event: "REQUEST_CHANGES", body: "x" },
          })
        ).status,
        422,
        "nor requests changes",
      );
      eq(
        (await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(lee))).state,
        "open",
        "decision still open",
      );
      expect(
        !(await ok<Review[]>("GET", `${V}/pulls/${pr2}/reviews`, as(lee))).some(
          (x) => x.user.login === anaBot.name,
        ),
        "no review recorded",
      );
      eq(
        (await act(anaBot, d.id, { action: "approve" })).status,
        403,
        "the author's Bot via /decisions",
      );
      const dm = (
        await ask(anaAuth, { kind: "merge", subject: pr2, asked_of: lee.name })
      ).json;
      await act(lee, dm.id, { action: "delegate", to: anaBot.name });
      eq(
        (await act(anaBot, dm.id, { action: "approve" })).status,
        403,
        "nor its merge",
      );
      // ana reviews her agent's change directly: it approves, and satisfies main's one required review.
      const pr = await branch(anaBot, "main");
      const blocked = (p: Pull) =>
        (p.merge_blockers ?? []).some((b) => b.reason === "approval required");
      expect(
        blocked(await ok<Pull>("GET", `${V}/pulls/${pr}`, as(lee))),
        "needs a review first",
      );
      const ar = await call("POST", `${V}/pulls/${pr}/reviews`, {
        auth: bearer(anaAuth),
        body: { event: "APPROVE" },
      });
      eq(ar.status, 200, `the agent's owner approves: ${ar.text}`);
      expect(
        !blocked(await ok<Pull>("GET", `${V}/pulls/${pr}`, as(lee))),
        "the owner's approval counts",
      );
      // bot2 and bot1 share an owner (the acceptance org): another principal's review counts.
      const pr3 = await branch(bot1, "main");
      const sr = await call("POST", `${V}/pulls/${pr3}/reviews`, {
        ...as(bot2),
        body: { event: "APPROVE" },
      });
      eq(sr.status, 200, `a sibling agent approves: ${sr.text}`);
      expect(
        !blocked(await ok<Pull>("GET", `${V}/pulls/${pr3}`, as(lee))),
        "the sibling's approval counts",
      );
    },
  );

  await check(
    "delegation: an approved merge decision is for its head: a push turns auto-merge off and reopens the decision; nothing merges",
    async () => {
      // main is protected (1 review): the approved merge waits on the gate, so the push lands first.
      try {
        const pr = await branch(bot1, "main");
        const d = (
          await ask(bot1, { kind: "merge", subject: pr, asked_of: kim.name })
        ).json;
        const a = await act(kim, d.id, { action: "approve" });
        eq(a.status, 200, `approve: ${a.text}`);
        expect(
          (await ok<Pull>("GET", `${V}/pulls/${pr}`, as(kim))).auto_merge !==
            null,
          "auto-merge on",
        );
        const name = `f${n}`;
        await git(work, "checkout", "-q", name);
        writeFileSync(join(work, `${name}-2.txt`), "more\n");
        await git(work, "add", ".");
        await git(work, "commit", "-qm", "more");
        await git(work, "push", "-q", remote(repo, bot1), `${name}:${name}`);
        await git(work, "checkout", "-q", "main");
        const pull = await ok<Pull>("GET", `${V}/pulls/${pr}`, as(kim));
        eq(
          [pull.auto_merge, pull.merged],
          [null, false],
          "auto-merge off, not merged",
        );
        eq(
          (await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(kim))).state,
          "open",
          "the decision is open again",
        );
        const tl = await ok<TimelineEvent[]>(
          "GET",
          `${V}/issues/${pr}/timeline`,
          as(kim),
        );
        expect(
          tl.some((e) => e.event === "auto_merge_disabled") &&
            tl.some((e) => e.event === "decision_reopened"),
          `timeline: ${tl.map((e) => e.event).join(",")}`,
        );
      } finally {
        await unprotect("main");
      }
    },
  );

  await check(
    "delegation: closing a pull request withdraws its open decisions (taken_back); the delegate's list is empty",
    async () => {
      const pr = await branch(bot1, "main");
      await request(bot1, pr, [lee.name]);
      const d = await reviewDecision(pr, lee);
      await act(lee, d.id, { action: "delegate", to: bot2.name });
      expect(
        (await ok<Decision[]>("GET", `${V}/decisions?for=@me`, as(bot2))).some(
          (x) => x.id === d.id,
        ),
        "bot2 holds it",
      );
      await ok("PATCH", `${V}/pulls/${pr}`, {
        ...as(bot1),
        body: { state: "closed" },
      });
      expect(
        !(await ok<Decision[]>("GET", `${V}/decisions?for=@me`, as(bot2))).some(
          (x) => x.id === d.id,
        ),
        "gone from bot2's list",
      );
      eq(
        (await ok<Decision>("GET", `${V}/decisions/${d.id}`, as(bot2))).state,
        "taken_back",
        "withdrawn",
      );
      const ev = await hooks.next(
        (h) =>
          h.event === "decision" &&
          hook(h)?.action === "taken_back" &&
          hook(h)?.decision?.id === d.id,
        "taken_back webhook",
      );
      eq(hook(ev)!.reason, "closed", "why");
      // Merging withdraws them too.
      const pr2 = await branch(bot1, "main");
      await request(bot1, pr2, [lee.name]);
      const d2 = await reviewDecision(pr2, lee);
      const m = await call("PUT", `${V}/pulls/${pr2}/merge`, {
        ...as(kim),
        body: { merge_method: "merge" },
      });
      eq(m.status, 200, `merge: ${m.text}`);
      eq(
        (await ok<Decision>("GET", `${V}/decisions/${d2.id}`, as(lee))).state,
        "taken_back",
        "withdrawn on merge",
      );
      expect(
        !(await ok<Decision[]>("GET", `${V}/decisions?for=@me`, as(lee))).some(
          (x) => x.id === d2.id,
        ),
        "gone from lee's list",
      );
    },
  );

  // ---- lead's decisions before landing step 2 ----
  await check(
    "delegation: require_merger_approval: the owner who approved its agent's change (delegated) merges it; the agent can't (405); the gate cites the chain",
    async () => {
      await ok(
        "PUT",
        `${V}/branches/${encodeURIComponent("agents/*")}/protection`,
        {
          body: {
            required_pull_request_reviews: {
              required_approving_review_count: 2,
              dismiss_stale_reviews: true,
              require_merger_approval: true,
            },
            enforce_admins: false,
            required_status_checks: null,
            restrictions: null,
          },
        },
      );
      try {
        const pr = await branch(anaBot, "agents/rel");
        await request(anaBot, pr, [lee.name]);
        const d = await reviewDecision(pr, lee);
        await act(lee, d.id, { action: "delegate", to: ana.name });
        const a = await call<Decision>("POST", `${V}/decisions/${d.id}`, {
          auth: bearer(anaAuth),
          body: { action: "approve" },
        });
        eq([a.status, a.json.counts], [200, true], `ana approves: ${a.text}`);
        // One of two: the blocker cites the counted approval's chain.
        const p = await ok<Pull>("GET", `${V}/pulls/${pr}`, as(lee));
        const need = (p.merge_blockers ?? []).find(
          (b) => b.reason === "approval required" && b.scope === "pull",
        );
        expect(
          need !== undefined &&
            need.hint.includes(`${ana.name} (delegated by ${lee.name})`),
          `the gate cites the chain: ${JSON.stringify(p.merge_blockers)}`,
        );
        await ok("POST", `${V}/pulls/${pr}/reviews`, {
          ...as(kim),
          body: { event: "APPROVE" },
        });
        const m = await call("PUT", `${V}/pulls/${pr}/merge`, {
          auth: bearer(anaBot),
          body: { merge_method: "merge" },
        });
        eq(m.status, 405, `the agent merges its own: ${m.text}`);
        expect(m.text.includes("require_merger_approval"), `why: ${m.text}`);
        const ok2 = await call("PUT", `${V}/pulls/${pr}/merge`, {
          auth: bearer(anaAuth),
          body: { merge_method: "merge" },
        });
        eq(ok2.status, 200, `ana, who approved, merges: ${ok2.text}`);
      } finally {
        await unprotect("agents/*");
      }
    },
  );

  await check(
    "delegation: a push by someone without write access turns a decision's auto-merge off and opens the decision again",
    async () => {
      const own = `dl-am-${R}`;
      const full = `${ana.name}/${own}`;
      const PV = `/api/v3/repos/${full}`;
      await ok("POST", "/api/repos", {
        auth: bearer(anaAuth),
        body: { owner: ana.name, name: own },
      });
      for (const [who, permission] of [
        [lee, "push"],
        [kim, "pull"],
      ] as [Principal, string][]) {
        const inv = await ok<{ id: number }>(
          "PUT",
          `${PV}/collaborators/${who.name}`,
          { auth: bearer(anaAuth), body: { permission } },
        );
        await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, {
          auth: bearer(who),
        });
      }
      const w = join(tmp, "dl-am");
      await git(tmp, "init", "-q", "-b", "main", w);
      writeFileSync(join(w, "a.txt"), "a\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "first");
      await git(w, "push", "-q", remote(full, anaAuth), "main");
      await ok("PUT", `${PV}/branches/main/protection`, {
        auth: bearer(anaAuth),
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            dismiss_stale_reviews: true,
          },
          enforce_admins: false,
          required_status_checks: null,
          restrictions: null,
        },
      });
      const forkName = `${own}-kf`;
      const fork = `${kim.name}/${forkName}`;
      eq(
        (
          await call("POST", `${PV}/forks`, {
            ...as(kim),
            body: { name: forkName },
          })
        ).status,
        202,
        "kim's fork",
      );
      const fw = join(tmp, "dl-am-fork");
      await git(tmp, "clone", "-q", remote(fork, kim), fw);
      await git(fw, "checkout", "-q", "-b", "fx");
      writeFileSync(join(fw, "f.txt"), "one\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "one");
      await git(fw, "push", "-q", remote(fork, kim), "fx");
      const pr = (
        await ok<{ number: number }>("POST", `${PV}/pulls`, {
          ...as(kim),
          body: {
            title: "from kim's fork",
            head: `${kim.name}:fx`,
            base: "main",
            head_repo: fork,
          },
        })
      ).number;
      const d = (
        await call<Decision>("POST", `${PV}/decisions`, {
          auth: bearer(anaAuth),
          body: { kind: "merge", subject: pr, asked_of: lee.name },
        })
      ).json;
      const a = await call<Decision>("POST", `${PV}/decisions/${d.id}`, {
        ...as(lee),
        body: { action: "approve" },
      });
      eq(a.status, 200, `approve: ${a.text}`);
      expect(
        (await ok<Pull>("GET", `${PV}/pulls/${pr}`, as(lee))).auto_merge !==
          null,
        "auto-merge on (held by the review rule)",
      );
      writeFileSync(join(fw, "f.txt"), "two\n");
      await git(fw, "commit", "-qam", "two");
      const f2 = await git(fw, "rev-parse", "HEAD");
      await git(fw, "push", "-q", remote(fork, kim), "fx");
      let p!: Pull;
      for (let i = 0; i < 60; i++) {
        p = await ok<Pull>("GET", `${PV}/pulls/${pr}`, as(lee));
        if (p.head.sha === f2) break;
        await new Promise((res) => setTimeout(res, 500));
      }
      eq(p.head.sha, f2, "the fork push re-syncs the pull request");
      eq([p.auto_merge, p.merged], [null, false], "auto-merge off, not merged");
      eq(
        (await ok<Decision>("GET", `${PV}/decisions/${d.id}`, as(lee))).state,
        "open",
        "the decision is open again",
      );
    },
  );
  await check(
    "delegation: decision events reach the index feed (/api/repos/:r/events?types=decision) with their chain",
    async () => {
      let f!: { events?: FeedEvent[] };
      for (let i = 0; i < 60; i++) {
        f = await ok<{ events?: FeedEvent[] }>(
          "GET",
          `/api/repos/${repo}/events?types=decision&limit=1000`,
          as(lee),
        );
        if (
          (f.events ?? []).some((e) => e.action === "delegated") &&
          f.events!.some((e) => e.action === "decided")
        )
          break;
        await new Promise((res) => setTimeout(res, 500));
      }
      const evs = f.events ?? [];
      const del = evs.find(
        (e) =>
          e.action === "delegated" &&
          (e.chain ?? e.decision?.chain ?? []).length > 0,
      );
      expect(
        del !== undefined,
        `a delegated event in the feed: ${JSON.stringify(evs.slice(0, 3))}`,
      );
      expect(
        evs.some((e) => e.action === "decided"),
        "a decided event in the feed",
      );
    },
  );
  await hooks.close();
}
