// The merge queue end to end (docs/api/pulls.md "Merge queue"; src/pulls/queue.ts): two agents' pull
// requests to a branch with a required check enter its queue through gh's mutation
// (enablePullRequestAutoMerge), the queue builds their groups on gh-readonly-queue refs, the
// test plays CI on each group's head, and they land in order, with nobody editing a table. Then
// a failing group leaves and the one behind it is rebuilt without it and lands. Run by
// tests/api/run.ts in the collab part, on a repository of its own.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers, type Principal, type Resp } from "./types.ts";

interface Pull {
  id: number;
  number: number;
  head: { sha: string };
  state: string;
  merged: boolean;
  merge_commit_sha: string;
  merged_by?: {
    login: string;
    type: string;
    agent_owner?: { login: string; type: string | null } | null;
  } | null;
  /** Its merge queue entry, or null when it isn't queued. */
  merge_queue_entry: Entry | null;
}
interface MergeGroup {
  base_sha: string;
  head_sha: string;
  head_ref: string;
}
interface QueueEntry {
  pull_number: number;
  state: string;
  position: number;
  /** null until its group is built. */
  merge_group: MergeGroup | null;
}
interface Queue {
  entries: QueueEntry[];
}
interface Protection {
  merge_queue?: { merge_method: string };
}
interface Rule {
  type: string;
  parameters?: { max_entries_to_build?: number; merge_method?: string };
  ruleset_id?: number;
}
interface Ruleset {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name: { include: string[]; exclude: string[] } };
  rules?: Rule[];
  bypass_actors?: unknown[];
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
interface TimelineEvent {
  event: string;
  reason?: string;
  actor?: { login: string; agent_owner?: { login: string } | null };
}
interface Blocked {
  merge_blockers?: { rule: string }[];
}
interface Entry {
  position: number;
  state: string;
}
interface GraphqlBody<T> {
  errors?: unknown;
  data: T;
}
interface GhPull {
  id: number;
  isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean;
  mergeQueueEntry?: { position: number } | null;
}
interface Enqueued {
  enqueuePullRequest: { mergeQueueEntry: { pullRequest: { number: number } } };
}

export async function mergeQueue(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `${t.R}-mq`;
  const alice = await mk("mqalice");
  const bob = await mk("mqbob");
  // CI's identity: a third writer, whose check posts trigger the landings. The queue's steps must
  // still act as each entry's enqueuer (the land step authorizes the event's actor).
  const carol = await mk("mqcarol");
  // The repository's admin sets protection; the site administrator has no role on acceptance's repositories.
  const keeper = await mk("mqkeeper");
  await t.mkRepo(R, {
    admins: [keeper.name],
    writers: [alice.name, bob.name, carol.name],
  });
  const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const api = v3;
  const work = join(tmp, "mq");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "README.md"), "queue\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, alice), "main");
  // GitHub keeps auto-merge off until the repository allows it.
  await ok("PATCH", api(""), {
    auth: bearer(keeper),
    body: { allow_auto_merge: true },
  });
  // The gateway's subrequest ceilings read its counter header; serve:system has none, so what's
  // kept is that the call answered.
  const budget = (r: Resp, what: string) =>
    expect(r.status < 300, `${what}: ${r.status} ${r.text}`);
  const wait = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
    ms = 60_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 400)}`,
        );
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const branchPr = async (name: string, who: Principal) => {
    await git(work, "fetch", "-q", remote(R, who), "main");
    await git(work, "checkout", "-q", "-B", name, "FETCH_HEAD");
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `add ${name}`);
    await git(work, "push", "-q", remote(R, who), name);
    return ok<Pull>("POST", api("/pulls"), {
      auth: bearer(who),
      body: { title: `Add ${name}`, head: name, base: "main" },
    });
  };
  /** CI's verdict at `sha`, as the CI service would post it. */
  const ci = (sha: string, state: string) =>
    ok("POST", v3(`/statuses/${sha}`), {
      auth: bearer(carol),
      body: { state, context: "ci" },
    });
  const gql = async <T>(
    who: Principal,
    query: string,
    variables: Record<string, unknown>,
  ) => {
    const r = await call<GraphqlBody<T>>("POST", "/api/graphql", {
      auth: `token ${who.token}`,
      body: { query, variables },
    });
    eq(r.status, 200, `graphql ${r.text}`);
    expect(
      r.json.errors === undefined,
      `graphql errors: ${JSON.stringify(r.json.errors)}`,
    );
    return r.json.data;
  };
  // gh pr merge's own queries (cli/cli pkg/cmd/pr/merge): it reads isMergeQueueEnabled and, on a
  // queue base, always calls enablePullRequestAutoMerge.
  const ghView = (who: Principal, n: number) =>
    gql<{ repository: { pullRequest: GhPull } }>(
      who,
      `query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) { id,number,state,headRefOid,isInMergeQueue,isMergeQueueEnabled,mergeQueueEntry{position,state} } } }`,
      { owner: "acceptance", repo: R, pr_number: n },
    ).then((d) => d.repository.pullRequest);
  const ghAuto = (who: Principal, id: number) =>
    gql(
      who,
      `mutation PullRequestAutoMerge($input:EnablePullRequestAutoMergeInput!){enablePullRequestAutoMerge(input: $input){clientMutationId}}`,
      { input: { pullRequestId: id, mergeMethod: "MERGE" } },
    );
  const queue = () =>
    ok<Queue>("GET", v3("/merge-queue?branch=main"), { auth: bearer(bob) });
  const pull = (n: number) =>
    ok<Pull>("GET", api(`/pulls/${n}`), { auth: bearer(bob) });
  const tip = async () =>
    must(
      (await git(work, "ls-remote", remote(R, bob), "refs/heads/main")).split(
        "\t",
      )[0],
      "main's sha",
    ).trim();
  /** Play CI on every built group still waiting: `verdict(entry)` says success or failure. */
  const groupOf = async (n: number) =>
    (
      await wait(
        queue,
        (q) =>
          q.entries.some(
            (e) =>
              e.pull_number === n &&
              e.state === "AWAITING_CHECKS" &&
              e.merge_group !== null,
          ),
        `group for #${n}`,
      )
    ).entries.find((e) => e.pull_number === n)!.merge_group!;

  await check(
    "merge queue: a rule with merge_queue; GitHub-shaped rule and refusal of direct merges",
    async () => {
      const r = await call<Protection>(
        "PUT",
        api("/branches/main/protection"),
        {
          auth: bearer(keeper),
          body: {
            required_status_checks: { strict: true, contexts: ["ci"] },
            required_pull_request_reviews: null,
            enforce_admins: true,
            restrictions: null,
            merge_queue: {
              check_response_timeout_minutes: 30,
              grouping_strategy: "ALLGREEN",
              max_entries_to_build: 5,
              max_entries_to_merge: 5,
              min_entries_to_merge: 1,
              min_entries_to_merge_wait_minutes: 0,
              merge_method: "MERGE",
            },
          },
        },
      );
      eq(r.status, 200, `PUT protection ${r.text}`);
      eq(r.json.merge_queue?.merge_method, "MERGE", "merge_queue stored");
      const rules = await ok<Rule[]>("GET", api("/rules/branches/main"), {
        auth: bearer(bob),
      });
      eq(
        rules.find((x) => x.type === "merge_queue")?.parameters
          ?.max_entries_to_build,
        5,
        "merge_queue rule",
      );
      const bad = await call("PUT", api("/branches/main/protection"), {
        auth: bearer(keeper),
        body: {
          required_status_checks: null,
          merge_queue: { merge_method: "MERGE" },
        },
      });
      eq(bad.status, 422, "merge_queue needs all seven parameters");

      // GitHub configures a queue in a ruleset: the branch's rule reads as one.
      const sets = await ok<Ruleset[]>("GET", v3("/rulesets"), {
        auth: bearer(bob),
      });
      const main = sets.find((x) => x.name === "main");
      eq(
        [main?.target, main?.enforcement, main?.rules],
        ["branch", "active", undefined],
        "listed, without its rules",
      );
      const one = await ok<Ruleset>("GET", v3(`/rulesets/${main?.id}`), {
        auth: bearer(bob),
      });
      eq(
        [
          one.conditions?.ref_name.include,
          one.rules?.find((x) => x.type === "merge_queue")?.parameters
            ?.merge_method,
          one.bypass_actors,
        ],
        [["refs/heads/main"], "MERGE", undefined],
        "the ruleset, with its merge_queue rule; bypass actors only for those who may change it",
      );
      eq(rules[0]?.ruleset_id, main?.id, "rules/branches names the ruleset");
      eq(
        (await call("GET", v3("/rulesets/1"), { auth: bearer(bob) })).status,
        404,
        "an unknown ruleset",
      );
    },
  );

  let p1: Pull, p2: Pull;
  await check(
    "merge queue: two agents' pull requests enter through enablePullRequestAutoMerge (gh pr merge --auto) and land in order",
    async () => {
      p1 = await branchPr("one", alice);
      p2 = await branchPr("two", bob);
      // Not ready yet (ci pending at the heads): auto-merge waits, nothing enters.
      const v1 = await ghView(alice, p1.number);
      eq(
        [v1.isMergeQueueEnabled, v1.isInMergeQueue],
        [true, false],
        "gh sees a queue base",
      );
      const direct = await call<Blocked>(
        "PUT",
        api(`/pulls/${p1.number}/merge`),
        { auth: bearer(alice), body: {} },
      );
      eq(direct.status, 405, `direct merge ${direct.text}`);
      // The refusal is GitHub's 405; what blocks the merge is on the pull request.
      const refused = await ok<Pull & Blocked>(
        "GET",
        api(`/pulls/${p1.number}`),
        {
          auth: bearer(alice),
        },
      );
      expect(
        (refused.merge_blockers ?? []).some((b) => b.rule === "merge_queue"),
        `merge_queue blocker: ${JSON.stringify(refused.merge_blockers)}`,
      );
      await ghAuto(alice, v1.id);
      await ghAuto(bob, (await ghView(bob, p2.number)).id);
      eq(
        (await pull(p1.number)).merge_queue_entry,
        null,
        "not in the queue before its checks pass",
      );
      // The heads' checks pass: each enters, #1 first.
      await ci(p1.head.sha, "success");
      await wait(
        () => pull(p1.number),
        (p) => p.merge_queue_entry !== null,
        "#1 enters",
      );
      await ci(p2.head.sha, "success");
      await wait(
        () => pull(p2.number),
        (p) => p.merge_queue_entry !== null,
        "#2 enters",
      );
      const view = await ghView(alice, p1.number);
      eq(
        [view.isInMergeQueue, view.mergeQueueEntry?.position],
        [true, 1],
        "gh sees #1 queued first",
      );
      // The groups: #1 on main, #2 on #1's group, each on its gh-readonly-queue ref.
      const base = await tip();
      const g1 = await groupOf(p1.number);
      const g2 = await groupOf(p2.number);
      eq([g1.base_sha, g2.base_sha], [base, g1.head_sha], "groups chain");
      expect(
        g1.head_ref ===
          `refs/heads/gh-readonly-queue/main/pr-${p1.number}-${p1.head.sha}`,
        `head_ref ${g1.head_ref}`,
      );
      const ls = await git(
        work,
        "ls-remote",
        remote(R, bob),
        "refs/heads/gh-readonly-queue/*",
      );
      expect(
        ls.includes(g1.head_sha) && ls.includes(g2.head_sha),
        `groups readable: ${ls}`,
      );
      // Nobody pushes to a group's ref.
      const push = await git(
        work,
        "push",
        remote(R, alice),
        `${p1.head.sha}:refs/heads/gh-readonly-queue/main/mine`,
      ).then(
        () => "pushed",
        (e: Error) => String(e.message),
      );
      expect(
        push.includes("merge queue"),
        `push to gh-readonly-queue: ${push}`,
      );
      // CI passes on #2's group first: it still waits for #1. The queue settles a group in the
      // status's own transaction (queueChecksChanged), so the next read has its answer.
      await ci(g2.head_sha, "success");
      eq(
        (await queue()).entries
          .filter(
            (e) => e.pull_number === p1.number || e.pull_number === p2.number,
          )
          .map((e) => [e.pull_number, e.state]),
        [
          [p1.number, "AWAITING_CHECKS"],
          [p2.number, "MERGEABLE"],
        ],
        "#2's group passed, behind #1's",
      );
      eq((await pull(p2.number)).merged, false, "#2 waits for #1");
      await ci(g1.head_sha, "success");
      await wait(
        () => pull(p2.number),
        (p) => p.merged,
        "#2 merged",
      );
      const m1 = await pull(p1.number);
      eq(
        [m1.merged, m1.merge_commit_sha, m1.merged_by?.login],
        [true, g1.head_sha, alice.name],
        "#1 merged as its group, by its enqueuer",
      );
      eq(
        (await pull(p2.number)).merge_commit_sha,
        g2.head_sha,
        "#2 merged as its group",
      );
      eq(await tip(), g2.head_sha, "main is #2's group");
      // The repository's ref log, oldest first: main's last two moves. It names an agent by its
      // bare name, without its owner.
      const log = (await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`))
        .filter((e) => e.ref === "refs/heads/main")
        .slice(-2);
      const bare = (n: string) => n.replace(/^.*\//, "");
      // Attributed to each enqueuer, not to carol, whose check posts triggered both landings.
      eq(
        log.map((e) => [e.agent, e.old, e.new]),
        [
          [bare(alice.name), base, g1.head_sha],
          [bare(bob.name), g1.head_sha, g2.head_sha],
        ],
        "main fast-forwarded twice, attributed",
      );
      eq(
        (await pull(p2.number)).merged_by?.login,
        bob.name,
        "#2 merged by bob",
      );
      // Credit: bob is an agent, so who he acted for goes with every act the queue made for him,
      // in REST, in the timeline, in GraphQL and in the group commit's provenance.
      // An agent's owner is the account its login is under (acceptance-agents, here).
      const bobOwner = bob.name.split("/")[0];
      const by = (await pull(p2.number)).merged_by;
      eq(
        [by?.type, by?.agent_owner?.login],
        ["Bot", bobOwner],
        "merged_by is bob, for his owner",
      );
      const merged = (
        await ok<TimelineEvent[]>("GET", v3(`/issues/${p2.number}/timeline`), {
          auth: bearer(bob),
        })
      ).find((e) => e.event === "merged");
      eq(
        [merged?.actor?.login, merged?.actor?.agent_owner?.login],
        [bob.name, bobOwner],
        "the timeline's merged event, for his owner",
      );
      const gm = await gql<{
        repository: {
          pullRequest: {
            mergedBy: { login: string; agentOwner?: { login: string } };
          };
        };
      }>(
        carol,
        `query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $n) { mergedBy { login ... on Bot { agentOwner { login } } } } } }`,
        { owner: "acceptance", repo: R, n: p2.number },
      );
      eq(
        [
          gm.repository.pullRequest.mergedBy.login,
          gm.repository.pullRequest.mergedBy.agentOwner?.login,
        ],
        [bob.name, bobOwner],
        "GraphQL mergedBy, for his owner",
      );
      const pv = await ok<{
        pushed_by: { login: string } | null;
        on_behalf_of: { login: string } | null;
      }>("GET", v3(`/provenance/${g2.head_sha}`), { auth: bearer(bob) });
      eq(
        [pv.pushed_by?.login, pv.on_behalf_of?.login],
        [bob.name, bobOwner],
        "the group commit's provenance",
      );
      eq((await queue()).entries, [], "queue empty");
      eq(
        (
          await git(
            work,
            "ls-remote",
            remote(R, bob),
            "refs/heads/gh-readonly-queue/*",
          )
        ).trim(),
        "",
        "group refs gone",
      );
    },
  );

  await check(
    "merge queue: a failing group leaves; the one behind it is rebuilt without it and lands",
    async () => {
      const a = await branchPr("three", alice);
      const b = await branchPr("four", bob);
      const c = await branchPr("five", alice);
      for (const p of [a, b, c]) await ci(p.head.sha, "success");
      // enqueuePullRequest straight away (ready), as each agent.
      for (const [p, who] of [
        [a, alice],
        [b, bob],
        [c, alice],
      ] as [Pull, Principal][]) {
        const id = (await ghView(who, p.number)).id;
        const d = await gql<Enqueued>(
          who,
          `mutation($input: EnqueuePullRequestInput!) { enqueuePullRequest(input: $input) { mergeQueueEntry { position state pullRequest { number } } } }`,
          { input: { pullRequestId: id, expectedHeadOid: p.head.sha } },
        );
        eq(
          d.enqueuePullRequest.mergeQueueEntry.pullRequest.number,
          p.number,
          "entry",
        );
      }
      const base = await tip();
      const ga = await groupOf(a.number);
      const gb = await groupOf(b.number);
      const gc = await groupOf(c.number);
      eq(
        [ga.base_sha, gb.base_sha, gc.base_sha],
        [base, ga.head_sha, gb.head_sha],
        "three groups chain",
      );
      await ci(gb.head_sha, "failure");
      // Groups are cumulative: #b's holds #a, which is undecided, so the failure may be #a's. #b
      // waits, unmergeable, until #a's own group is judged (merge-queue-ops.ts failedOwn).
      const held = await wait(
        queue,
        (q) =>
          q.entries.find((e) => e.pull_number === b.number)?.state ===
          "UNMERGEABLE",
        "#b unmergeable",
      );
      eq(
        held.entries.map((e) => e.pull_number),
        [a.number, b.number, c.number],
        "#b waits for #a's verdict",
      );
      // #a passes, so the failure was #b's own: it leaves (CI_FAILURE), and #c is rebuilt on #a's group.
      await ci(ga.head_sha, "success");
      const gc2 = await wait(
        queue,
        (q) =>
          q.entries.every((e) => e.pull_number !== b.number) &&
          q.entries.find((e) => e.pull_number === c.number)?.merge_group
            ?.base_sha === ga.head_sha,
        "#c rebuilt",
      ).then(
        (q) =>
          must(
            q.entries.find((e) => e.pull_number === c.number),
            "#c's entry",
          ).merge_group!,
      );
      expect(gc2.head_sha !== gc.head_sha, "a new group for #c");
      const pb = await pull(b.number);
      eq(
        [pb.merged, pb.merge_queue_entry, pb.state],
        [false, null, "open"],
        "#b out of the queue, still open",
      );
      const tl = await ok<TimelineEvent[]>(
        "GET",
        api(`/issues/${b.number}/timeline`),
        { auth: bearer(bob) },
      );
      const removed = tl.find((e) => e.event === "removed_from_merge_queue");
      eq(
        removed?.reason,
        "CI_FAILURE",
        `timeline: ${JSON.stringify(tl.map((e) => e.event))}`,
      );
      await ci(gc2.head_sha, "success");
      await wait(
        () => pull(c.number),
        (p) => p.merged,
        "#c merged",
      );
      eq(
        [(await pull(a.number)).merged, await tip()],
        [true, gc2.head_sha],
        "#a then #c landed",
      );
    },
  );

  await check(
    "merge queue: REBASE onto an unchanged base still builds a group of its own: the head's green checks don't count, the group's do",
    async () => {
      await ok("PUT", api("/branches/main/protection"), {
        auth: bearer(keeper),
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: true,
          restrictions: null,
          merge_queue: {
            check_response_timeout_minutes: 30,
            grouping_strategy: "ALLGREEN",
            max_entries_to_build: 5,
            max_entries_to_merge: 5,
            min_entries_to_merge: 1,
            min_entries_to_merge_wait_minutes: 0,
            merge_method: "REBASE",
          },
        },
      });
      const p = await branchPr("rebased", bob);
      const base = await tip();
      await ci(p.head.sha, "success");
      await call("PUT", v3(`/pulls/${p.number}/queue`), {
        auth: bearer(bob),
        body: {},
      });
      // The group: the head's commit replayed (a new committer), on main as it is.
      const g = await groupOf(p.number);
      expect(
        g.head_sha !== p.head.sha,
        `the group is a commit of its own, not the head (${g.head_sha})`,
      );
      eq(g.base_sha, base, "built on main");
      // groupOf saw the group built and awaiting its own checks: the head's green check was
      // already there, and the queue's answer to it is that wait.
      eq(
        [(await pull(p.number)).merged, await tip()],
        [false, base],
        "the head's green check doesn't land it",
      );
      await ci(g.head_sha, "success");
      const m = await wait(
        () => pull(p.number),
        (x) => x.merged,
        "rebased #p merged",
      );
      eq(
        [m.merge_commit_sha, m.merged_by?.login, await tip()],
        [g.head_sha, bob.name, g.head_sha],
        "main fast-forwarded to the group it checked, by its enqueuer",
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      const made = log.find(
        (e) =>
          e.ref ===
            `refs/heads/gh-readonly-queue/main/pr-${p.number}-${p.head.sha}` &&
          e.old === "0".repeat(40),
      );
      eq(
        // The log runs oldest first: main's last move is the landing.
        log.filter((e) => e.ref === "refs/heads/main").at(-1)?.old,
        base,
        "main moved from its tip",
      );
      eq(
        [made?.new, made?.agent],
        [g.head_sha, bob.name.replace(/^.*\//, "")],
        "the group's ref, by the enqueuer",
      );
    },
  );

  await check("merge queue: dequeue, and the stale-head guard", async () => {
    // MERGE again: the group is a new commit whose required check nobody posts until after the
    // DELETE, so the entry can't land first (under REBASE its group is the already-green head).
    await ok("PUT", api("/branches/main/protection"), {
      auth: bearer(keeper),
      body: {
        required_status_checks: { strict: true, contexts: ["ci"] },
        required_pull_request_reviews: null,
        enforce_admins: true,
        restrictions: null,
        merge_queue: {
          check_response_timeout_minutes: 30,
          grouping_strategy: "ALLGREEN",
          max_entries_to_build: 5,
          max_entries_to_merge: 5,
          min_entries_to_merge: 1,
          min_entries_to_merge_wait_minutes: 0,
          merge_method: "MERGE",
        },
      },
    });
    const d = await branchPr("six", bob);
    await ci(d.head.sha, "success");
    const base = await tip();
    const jump = await call("PUT", v3(`/pulls/${d.number}/queue`), {
      auth: bearer(bob),
      body: { jump: true },
    });
    eq(
      jump.status,
      403,
      `a writer who can't bypass the rule can't jump: ${jump.text}`,
    );
    // expected_head_sha is the stale-head guard: a head the pull has moved past enters nobody.
    const stale = await call("PUT", v3(`/pulls/${d.number}/queue`), {
      auth: bearer(bob),
      body: { expected_head_sha: "0".repeat(40) },
    });
    expect(
      stale.status === 409 || stale.status === 422,
      `a stale expected_head_sha is refused: ${stale.status} ${stale.text}`,
    );
    eq(
      (await pull(d.number)).merge_queue_entry,
      null,
      "the refused request queued nothing",
    );
    const put = await call<Entry>("PUT", v3(`/pulls/${d.number}/queue`), {
      auth: bearer(bob),
      body: { expected_head_sha: d.head.sha },
    });
    eq(put.status, 201, `enqueue ${put.text}`);
    budget(put, "PUT queue");
    eq([put.json.position, put.json.state], [1, "QUEUED"], "entry");
    const g = await call("GET", v3("/merge-queue?branch=main"), {
      auth: bearer(bob),
    });
    budget(g, "GET merge-queue");
    const group = await groupOf(d.number);
    const del = await call("DELETE", v3(`/pulls/${d.number}/queue`), {
      auth: bearer(bob),
    });
    eq(del.status, 204, `dequeue ${del.text}`);
    budget(del, "DELETE queue");
    eq(
      (
        await call("DELETE", v3(`/pulls/${d.number}/queue`), {
          auth: bearer(bob),
        })
      ).status,
      204,
      "dequeue again: 204 whether or not it was in the queue",
    );
    // CI answers late, on a group that's gone: nothing lands.
    await ci(group.head_sha, "success");
    const pd = await pull(d.number);
    eq(
      [pd.merge_queue_entry, pd.merged, pd.state],
      [null, false, "open"],
      "out, unmerged, open",
    );
    const tl = await ok<TimelineEvent[]>(
      "GET",
      api(`/issues/${d.number}/timeline`),
      { auth: bearer(bob) },
    );
    eq(
      tl.find((e) => e.event === "removed_from_merge_queue")?.reason,
      "MANUAL",
      "removed by hand",
    );
    eq(await tip(), base, "main untouched");
    eq(
      (
        await git(
          work,
          "ls-remote",
          remote(R, bob),
          "refs/heads/gh-readonly-queue/*",
        )
      ).trim(),
      "",
      "the group's ref is gone",
    );
    // Reads with the queue are as cheap as before.
    const r = await call("GET", api(`/pulls/${d.number}`), {
      auth: bearer(bob),
    });
    budget(r, "GET pull");
  });
}
