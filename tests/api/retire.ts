// Retiring an agent (V2-3; docs/api/accounts.md "Retiring an agent"; program projects/platform/notebooks/
// agents-tree.md "Retiring hands back"). The program's own four-level tree, person → lead →
// project lead → worker, with real git clients: the worker authors a pull request (auto-merge on,
// waiting on a check), is asked to review another, and is assigned an issue. Its project lead
// retires it: the worker stops at once and for good, its open work moves to the project lead
// (assignments and review requests reassigned; its pull request keeps its author and gains the
// project lead as assignee; its auto-merge turned off), the project lead hears of each and gets one
// notice, and a later @mention of the worker reaches the project lead, saying so.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Login {
  login: string;
}
/** An account's page, as the tree shows it. */
interface Agent {
  id: number;
  login: string;
  retired_at?: string;
  retired?: boolean;
  revoked: boolean;
  cascade: { kind: string } | null;
  token: string;
  creator?: Login;
  chain?: Login[];
}
interface Item {
  number: number;
  user: Login;
  assignees: Login[];
  auto_merge: { enabled_by?: Login } | null;
}
interface Thread {
  reason: string;
  subject: { url: string };
  retired_mention?: unknown;
}
/** Who a call is made as: a token (and a name, where a git remote is made). */
type Actor = { name: string; token: string };

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, git, sh, tmp, mk, mkRepo, bearer, remote, R } =
    t;
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
  ) => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > 20_000)
        throw new Error(
          `${what}: not after 20 s: ${JSON.stringify(v).slice(0, 1500)}`,
        );
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const ALL = {
    permissions: {
      contents: "write",
      issues: "write",
      pull_requests: "write",
      metadata: "read",
      // An agent can only make agents if its own grant says so.
      agents: "write",
    },
    repositories: "all",
  };

  // The tree: a person, their lead, the lead's project lead, and its worker. An agent's first
  // token comes with its creation, as a full-access one.
  const person = await mk("rt-person", "user");
  const asAgent = (a: { login: string; token: string }): Actor => ({
    name: a.login,
    token: a.token,
  });
  const lead = asAgent(
    await ok<Agent>("POST", "/api/v3/user/agents", {
      ...as(person),
      body: { name: `rt-lead-${R}` },
    }),
  );
  const leadLogin = lead.name;
  const plead = asAgent(
    await ok<Agent>("POST", "/api/v3/user/agents", {
      ...as(lead),
      body: { name: `rt-plead-${R}`, grant: ALL },
    }),
  );
  const pleadLogin = plead.name;
  const madeWorker = await ok<Agent>("POST", "/api/v3/user/agents", {
    ...as(plead),
    body: { name: `rt-worker-${R}`, grant: ALL },
  });
  const worker = asAgent(madeWorker);
  const workerLogin = worker.name;
  const stranger = await mk("rt-stranger", "user");
  // The worker made agents too: a sub-agent, and that one's own.
  const NARROW = {
    permissions: { contents: "read", metadata: "read", agents: "write" },
    repositories: "all",
  };
  const sub = asAgent(
    await ok<Agent>("POST", "/api/v3/user/agents", {
      ...as(worker),
      body: { name: `rt-sub-${R}`, grant: NARROW },
    }),
  );
  const subLogin = sub.name;
  const subsub = asAgent(
    await ok<Agent>("POST", "/api/v3/user/agents", {
      ...as(sub),
      body: { name: `rt-subsub-${R}`, grant: NARROW },
    }),
  );
  const subsubLogin = subsub.name;

  const adm = await mk("rt-adm"); // the repository's admin: protection is its to set
  const repo = await mkRepo(`rt-${R}`, {
    admins: [adm.name],
    writers: [person.name, leadLogin, pleadLogin, workerLogin],
  });
  const V = `/api/v3/repos/${repo}`;
  // Auto-merge is each repository's to allow, and this suite's worker turns it on.
  await ok("PATCH", V, { ...as(adm), body: { allow_auto_merge: true } });
  // main needs a check before anything merges, so the worker's auto-merge waits.
  const work = join(tmp, "rt");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (file: string) => {
    writeFileSync(join(work, file), `${file} ${Math.random()}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-q", "-m", file);
  };
  const push = async (who: Actor, ref: string) => {
    // Basic for an owned agent ignores the username; `owner/name` can't sit in a URL's userinfo.
    const user = {
      name: who.name.slice(who.name.lastIndexOf("/") + 1),
      token: who.token,
    };
    const r = await sh("git", ["push", remote(repo, user), ref], work);
    eq(r.code, 0, `push ${ref} as ${who.name}: ${r.stderr}`);
  };
  await commit("README");
  await push(person, "HEAD:refs/heads/main");
  await ok("PUT", `${V}/branches/main/protection`, {
    ...as(adm),
    body: {
      required_pull_request_reviews: null,
      required_status_checks: { strict: false, contexts: ["gate/rt"] },
      enforce_admins: true,
      restrictions: null,
    },
  });

  // The worker's open work: a pull request it authored, with auto-merge on; a review asked of it on
  // the person's pull request; an issue assigned to it.
  await git(work, "checkout", "-q", "-b", "w1");
  await commit("w1.txt");
  await push(worker, "HEAD:refs/heads/w1");
  const mine = await ok<Item>("POST", `${V}/pulls`, {
    ...as(worker),
    body: { title: "Worker's change", head: "w1", base: "main" },
  });
  const am = await ok<Item>("PUT", `${V}/pulls/${mine.number}/auto-merge`, {
    ...as(worker),
    body: {},
  });
  eq(
    am.auto_merge?.enabled_by?.login,
    workerLogin,
    "the worker's auto-merge is on",
  );
  await git(work, "checkout", "-q", "main");
  await git(work, "checkout", "-q", "-b", "p1");
  await commit("p1.txt");
  await push(person, "HEAD:refs/heads/p1");
  const theirs = await ok<Item>("POST", `${V}/pulls`, {
    ...as(person),
    body: { title: "Person's change", head: "p1", base: "main" },
  });
  await ok("POST", `${V}/pulls/${theirs.number}/requested_reviewers`, {
    ...as(person),
    body: { reviewers: [workerLogin] },
  });
  const issue = await ok<Item>("POST", `${V}/issues`, {
    ...as(person),
    body: { title: "Tabs crash the parser", assignees: [workerLogin] },
  });
  // A closed issue it was assigned stays as it is.
  const closed = await ok<Item>("POST", `${V}/issues`, {
    ...as(person),
    body: { title: "Old", assignees: [workerLogin] },
  });
  await ok("PATCH", `${V}/issues/${closed.number}`, {
    ...as(person),
    body: { state: "closed" },
  });

  // Another person's repository, where the whole chain was given a role and the worker an issue;
  // then the project lead loses its role there: that issue can't be handed to it.
  const sideName = `side-${R}`;
  await ok("POST", "/api/v3/user/repos", {
    ...as(stranger),
    body: { name: sideName, private: true },
  });
  const S = `/api/v3/repos/${stranger.name}/${sideName}`;
  const sideFull = `${stranger.name}/${sideName}`;
  for (const login of [person.name, leadLogin, pleadLogin, workerLogin])
    // An invitation never reaches a person's or an owner's inbox on the system (a known gap), so the
    // administrator's grant route stands in for the invitation's accept.
    await ok(
      "PUT",
      `/api/admin/repos/${encodeURIComponent(sideFull)}/grants/${encodeURIComponent(login)}`,
      { body: { role: "write" } },
    );
  const far = await ok<Item>("POST", `${S}/issues`, {
    ...as(stranger),
    body: { title: "Over there", assignees: [workerLogin] },
  });

  // The worker's own involvement index has all four before it's retired (they reach it by queue).
  await poll(
    async () =>
      (
        await ok<{ items: { repository_url: string; number: number }[] }>(
          "GET",
          `/api/v3/search/issues?q=${encodeURIComponent(`involves:${workerLogin} is:open`)}`,
          as(worker),
        )
      ).items
        .map((i) => `${i.repository_url.split("/").pop()}#${i.number}`)
        .sort(),
    (ns) =>
      [mine.number, theirs.number, issue.number].every((n) =>
        ns.includes(`${repo.split("/").pop()}#${n}`),
      ) && ns.includes(`${sideName}#${far.number}`),
    "the worker's involvement index",
  );
  eq(
    (
      await call(
        "DELETE",
        `${S}/collaborators/${encodeURIComponent(pleadLogin)}`,
        as(stranger),
      )
    ).status,
    204,
    "the project lead loses its role there",
  );

  await check(
    "retire: only those above an agent may retire it; a stranger, an agent below and a person are refused",
    async () => {
      const r = await call(
        "POST",
        `/api/v3/users/${encodeURIComponent(workerLogin)}/retire`,
        as(stranger),
      );
      eq(r.status, 403, `a stranger: ${r.text}`);
      eq(
        (
          await call(
            "POST",
            `/api/v3/users/${encodeURIComponent(pleadLogin)}/retire`,
            as(worker),
          )
        ).status,
        403,
        "an agent retires its creator",
      );
      // Gap: docs/api/accounts.md:292 says not an agent is 404; apps/api/src/service.ts's retire route
      // needs an `owner/name` login, so a person's falls through to 405.
      eq(
        (await call("POST", `/api/v3/users/${person.name}/retire`, as(lead)))
          .status,
        404,
        "a person is no agent to retire",
      );
      eq(
        (await call("POST", `/api/v3/users/rt-nobody-${R}/retire`, as(plead)))
          .status,
        404,
        "no such agent",
      );
    },
  );

  let retired: Agent;
  await check(
    "retire: the project lead retires its worker: 202, retired_at, the cascade shown, and the worker stops at once",
    async () => {
      const r = await call<Agent>(
        "POST",
        `/api/v3/users/${encodeURIComponent(workerLogin)}/retire`,
        as(plead),
      );
      eq(r.status, 202, `retire: ${r.text}`);
      retired = r.json;
      eq(
        [retired.login, retired.revoked, retired.retired],
        [workerLogin, true, true],
        `the answer (docs/api/accounts.md: 202, the agent and retired: true) ${r.text}`,
      );
      eq(
        (await call("GET", "/api/v3/user", as(worker))).status,
        401,
        "its token ends at once",
      );
      const again = await call<Agent>(
        "POST",
        `/api/v3/users/${encodeURIComponent(workerLogin)}/retire`,
        as(lead),
      );
      eq(
        [again.status, again.json.retired],
        [202, true],
        "retiring again (by an ancestor) answers the same",
      );
    },
  );

  await check(
    "retire: its open work moves to the project lead, a bounded page at a time, and the cascade clears",
    async () => {
      // The hand-back runs on the agent's own schedule: wait for its last visible step.
      await poll(
        () => ok<Item>("GET", `${V}/pulls/${mine.number}`, as(person)),
        (p) => p.assignees.some((a) => a.login === pleadLogin),
        "the hand-back reaches the pull request",
      );
      const pr = await ok<Item>("GET", `${V}/pulls/${mine.number}`, as(person));
      eq(
        [pr.user.login, pr.assignees.map((a) => a.login), pr.auto_merge],
        [workerLogin, [pleadLogin], null],
        "its pull request keeps its author, gains the project lead, and its auto-merge is off",
      );
      const reviewers = await ok<{ users: Login[] }>(
        "GET",
        `${V}/pulls/${theirs.number}/requested_reviewers`,
        as(person),
      );
      eq(
        reviewers.users.map((u) => u.login),
        [pleadLogin],
        "the review request moved",
      );
      const is = await ok<Item>(
        "GET",
        `${V}/issues/${issue.number}`,
        as(person),
      );
      eq(
        is.assignees.map((a) => a.login),
        [pleadLogin],
        "the assignment moved",
      );
      const old = await ok<Item>(
        "GET",
        `${V}/issues/${closed.number}`,
        as(person),
      );
      eq(
        old.assignees.map((a) => a.login),
        [workerLogin],
        "a closed issue is left as it was",
      );
      const there = await ok<Item>(
        "GET",
        `/api/v3/repos/${stranger.name}/${sideName}/issues/${far.number}`,
        as(stranger),
      );
      eq(
        there.assignees.map((a) => a.login),
        [],
        "where the project lead can't reach: the worker leaves it, nobody is added",
      );
      const tl = await ok<{ event: string; handed_from?: Login }[]>(
        "GET",
        `${V}/issues/${mine.number}/timeline?per_page=100`,
        as(person),
      );
      expect(
        tl.some((e) => e.event === "auto_merge_disabled"),
        `auto_merge_disabled on the timeline: ${JSON.stringify(tl.map((e) => e.event))}`,
      );
      // Gap: docs/api/accounts.md:310 gives each hand-back event `handed_from`; the Repo keeps it
      // (agent-work-ops.ts handBack) but REST's timeline (apps/api/src/rest/timeline-ops.ts) never says it.
      // Each hand-back says whose work it was, as a user (the web's timeline reads it).
      const handed = tl.filter((e) => e.handed_from !== undefined);
      expect(
        handed.length > 0 &&
          handed.every((e) => e.handed_from?.login === workerLogin),
        `handed_from on the hand-back's events: ${JSON.stringify(tl.map((e) => [e.event, e.handed_from?.login]))}`,
      );
      // Gap, asserted last: docs/api/accounts.md:277 shows the retired agent's page with retired_at
      // and the cascade until it's done; the system answers 404 for it.
      const page = await call<Agent>(
        "GET",
        `/api/v3/users/${encodeURIComponent(workerLogin)}`,
        as(person),
      );
      eq(
        [page.status, page.json.retired_at !== undefined, page.json.cascade],
        [200, true, null],
        `the retired agent's page: ${page.text.slice(0, 200)}`,
      );
    },
  );

  await check(
    "retire: the agents it made move up to the project lead and keep working; their chains follow, down the tree",
    async () => {
      const links = (u: Agent) => (u.chain ?? []).map((l) => l.login);
      const up = [pleadLogin, leadLogin, person.name];
      const s1 = await poll(
        () =>
          ok<Agent>(
            "GET",
            `/api/v3/users/${encodeURIComponent(subLogin)}`,
            as(person),
          ),
        (u) => u.creator?.login === pleadLogin,
        "the sub-agent moves up",
      );
      eq(links(s1), up, "its chain");
      const s2 = await poll(
        () =>
          ok<Agent>(
            "GET",
            `/api/v3/users/${encodeURIComponent(subsubLogin)}`,
            as(person),
          ),
        (u) => links(u)[1] === pleadLogin,
        "its own agent's chain follows",
      );
      eq(
        [s2.creator?.login, links(s2)],
        [subLogin, [subLogin, ...up]],
        "the next level down",
      );
      eq(
        (await call("GET", "/api/v3/user", as(sub))).status,
        200,
        "the sub-agent still works",
      );
      eq(
        (await call("GET", "/api/v3/user", as(subsub))).status,
        200,
        "and its own",
      );
      const mine = await poll(
        () => ok<Login[]>("GET", "/api/v3/user/agents", as(plead)),
        (as_) => as_.some((a) => a.login === subLogin),
        "the project lead lists it",
      );
      eq(
        mine.map((a) => a.login).sort(),
        [subLogin],
        "the project lead's agents: the one that moved up (a retired one isn't listed)",
      );
    },
  );

  await check(
    "retire: the project lead hears of each item, though it retired the worker itself, and gets one notice",
    async () => {
      const threads = await poll(
        () => ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(plead)),
        (ts) =>
          [mine.number, theirs.number, issue.number].every((n) =>
            ts.some((x) => x.subject.url.endsWith(`/${n}`)),
          ),
        "the project lead's notifications",
      );
      const reason = (n: number) =>
        threads.find((x) => x.subject.url.endsWith(`/${n}`))?.reason;
      eq(
        [reason(mine.number), reason(theirs.number), reason(issue.number)],
        ["assign", "review_requested", "assign"],
        "reasons",
      );
      const notices = await poll(
        () =>
          ok<{ subject: { title: string } }[]>(
            "GET",
            "/api/v3/user/notices?all=true",
            as(plead),
          ),
        (ns) => ns.some((n) => n.subject.title.includes(workerLogin)),
        "the notice",
      );
      const n = notices.find((x) => x.subject.title.includes(workerLogin));
      expect(
        /3 open items were handed to you; 1 item in a repository you can't reach was left unassigned; 1 agent it made reports to you now$/.test(
          n!.subject.title,
        ),
        `notice: ${n!.subject.title}`,
      );
      expect(
        !n!.subject.title.includes(sideName),
        "the notice names no repository it can't reach",
      );
    },
  );

  await check(
    "retire: a later @mention of the worker reaches the project lead, and says so",
    async () => {
      const later = await ok<Item>("POST", `${V}/issues`, {
        ...as(person),
        body: { title: "Follow-up", body: `@${workerLogin} what about tabs?` },
      });
      const ts = await poll(
        () => ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(plead)),
        (xs) => xs.some((x) => x.subject.url.endsWith(`/${later.number}`)),
        "the mention",
      );
      const th = ts.find((x) => x.subject.url.endsWith(`/${later.number}`));
      eq(
        [th!.reason, th!.retired_mention],
        ["mention", { login: workerLogin }],
        "a mention, for the retired worker",
      );
    },
  );

  await check(
    "retire: for good: no restore, and its login is never freed",
    async () => {
      eq(
        (
          await call(
            "POST",
            `/api/v3/user/agents/${encodeURIComponent(workerLogin)}/restore`,
            as(person),
          )
        ).status,
        404,
        "restore",
      );
      const again = await call("POST", "/api/v3/user/agents", {
        ...as(person),
        body: { name: `rt-worker-${R}` },
      });
      eq(again.status, 422, `the login: ${again.text}`);
      eq(
        (
          await ok<Agent>(
            "GET",
            `/api/v3/users/${encodeURIComponent(workerLogin)}`,
            as(person),
          )
        ).id,
        madeWorker.id,
        "the account stays, under its name",
      );
    },
  );
}
