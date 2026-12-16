// The merge queue end to end (docs/api/pulls.md "Merge queue"; src/pulls/queue.ts): two agents' pull
// requests to a branch with a required check enter its queue through gh's mutation
// (enablePullRequestAutoMerge), the queue builds their groups on gh-readonly-queue refs, the
// test plays CI on each group's head, and they land in order, with nobody editing a table. Then
// a failing group leaves and the one behind it is rebuilt without it and lands. Run by
// tests/api/run.ts in the collab part, on a repository of its own.
import { writeFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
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
  merge_queue?: {
    merge_method: string;
    check_response_timeout_minutes?: number;
  };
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
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [alice.name, bob.name, carol.name], readers: [] },
  });
  const api = (p: string) => `/api/repos/${R}${p}`;
  const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const work = join(tmp, "mq");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "README.md"), "queue\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, alice), "main");
  const budget = (r: Resp, what: string, max = 10) => {
    const n = Number(r.headers.get("x-githost-subrequests"));
    expect(n > 0 && n <= max, `${what}: ${n} subrequests`);
  };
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

  await check(
    "rulesets: a GitHub script creates, updates and deletes one through Octokit, over the branch's own rule",
    async () => {
      const kit = (token: string) =>
        new Octokit({
          baseUrl: `${t.BASE}/api/v3`,
          auth: token,
          log: { debug() {}, info() {}, warn() {}, error() {} },
        });
      const admin = kit(t.TOKEN);
      const queue = {
        type: "merge_queue" as const,
        parameters: {
          // main's queue as the steps below need it, with a timeout of its own.
          check_response_timeout_minutes: 45,
          grouping_strategy: "ALLGREEN" as const,
          max_entries_to_build: 5,
          max_entries_to_merge: 5,
          merge_method: "MERGE" as const,
          min_entries_to_merge: 1,
          min_entries_to_merge_wait_minutes: 0,
        },
      };
      const repo = { owner: "acceptance", repo: R };
      // A writer isn't an admin: refused, and nothing is made.
      const refused = await kit(bob.token)
        .rest.repos.createRepoRuleset({
          ...repo,
          name: "release",
          enforcement: "active",
          conditions: { ref_name: { include: ["release/*"], exclude: [] } },
          rules: [{ type: "deletion" }],
        })
        .then(
          () => 0,
          (e: { status: number }) => e.status,
        );
      eq(refused, 403, "a writer creates no ruleset");

      // As a workflow sets up a queue: on the default branch, protected already, it adds the rule.
      const made = await admin.rest.repos.createRepoRuleset({
        ...repo,
        name: "queue",
        enforcement: "active",
        conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
        rules: [queue],
      });
      eq(made.status, 201, "created");
      eq(
        [
          made.data.conditions?.ref_name?.include,
          made.data.rules?.some((r) => r.type === "required_status_checks"),
          made.data.rules?.find((r) => r.type === "merge_queue")?.parameters,
        ],
        [["refs/heads/main"], true, queue.parameters],
        "main's rule kept its required check and took the queue",
      );
      const classic = await ok<Protection>(
        "GET",
        api("/branches/main/protection"),
        { auth: bearer(bob) },
      );
      eq(
        classic.merge_queue?.check_response_timeout_minutes,
        45,
        "one rule, two views: classic protection reads the ruleset's queue",
      );

      // A ruleset of its own, then moved, then deleted.
      const rel = await admin.rest.repos.createRepoRuleset({
        ...repo,
        name: "release",
        target: "branch",
        enforcement: "active",
        bypass_actors: [
          { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
        ],
        conditions: {
          ref_name: { include: ["refs/heads/release/*"], exclude: [] },
        },
        rules: [
          { type: "deletion" },
          { type: "non_fast_forward" },
          {
            type: "pull_request",
            parameters: {
              required_approving_review_count: 2,
              dismiss_stale_reviews_on_push: true,
              require_code_owner_review: false,
              require_last_push_approval: false,
              required_review_thread_resolution: true,
            },
          },
        ],
      });
      const id = rel.data.id;
      const got = await admin.rest.repos.getRepoRuleset({
        ...repo,
        ruleset_id: id,
      });
      eq(
        [
          got.data.rules?.map((r) => r.type).sort(),
          got.data.bypass_actors?.map((a) => a.actor_type),
        ],
        [["deletion", "non_fast_forward", "pull_request"], ["RepositoryRole"]],
        "read back as written, admins bypassing",
      );
      const moved = await admin.rest.repos.updateRepoRuleset({
        ...repo,
        ruleset_id: id,
        conditions: {
          ref_name: { include: ["refs/heads/rel/*"], exclude: [] },
        },
        rules: [{ type: "deletion" }],
      });
      eq(
        [
          moved.data.conditions?.ref_name?.include,
          moved.data.rules?.map((r) => r.type),
        ],
        [["refs/heads/rel/*"], ["deletion"]],
        "moved, its rules replaced whole",
      );
      const names = async () =>
        (await admin.rest.repos.getRepoRulesets(repo)).data.map((r) => r.name);
      eq(
        (await names()).includes("release/*"),
        false,
        "the old pattern is unprotected",
      );
      await admin.rest.repos.deleteRepoRuleset({
        ...repo,
        ruleset_id: moved.data.id,
      });
      eq((await names()).includes("rel/*"), false, "deleted");

      // What isn't kept here is refused by name, never answered with less.
      const bad = await admin.rest.repos
        .createRepoRuleset({
          ...repo,
          name: "two",
          enforcement: "evaluate",
          conditions: { ref_name: { include: ["a", "b"], exclude: [] } },
          rules: [],
        })
        .then(
          () => 0,
          (e: { status: number }) => e.status,
        );
      eq(bad, 422, "evaluate mode and two patterns");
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
      expect(
        (direct.json.merge_blockers ?? []).some(
          (b) => b.rule === "merge_queue",
        ),
        `merge_queue blocker: ${direct.text}`,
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
      // The repository's ref log, newest first: main's last two moves.
      const log = (await ok<LogEntry[]>("GET", api("/log")))
        .filter((e) => e.ref === "refs/heads/main")
        .slice(0, 2)
        .reverse();
      // Attributed to each enqueuer, not to carol, whose check posts triggered both landings.
      eq(
        log.map((e) => [e.agent, e.old, e.new]),
        [
          [alice.name, base, g1.head_sha],
          [bob.name, g1.head_sha, g2.head_sha],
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
      const by = (await pull(p2.number)).merged_by;
      eq(
        [by?.type, by?.agent_owner?.login],
        ["Bot", "acceptance"],
        "merged_by is bob, for his owner",
      );
      const merged = (
        await ok<TimelineEvent[]>("GET", v3(`/issues/${p2.number}/timeline`))
      ).find((e) => e.event === "merged");
      eq(
        [merged?.actor?.login, merged?.actor?.agent_owner?.login],
        [bob.name, "acceptance"],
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
        [bob.name, "acceptance"],
        "GraphQL mergedBy, for his owner",
      );
      const pv = await ok<{
        pushed_by: { login: string } | null;
        on_behalf_of: { login: string } | null;
      }>("GET", v3(`/provenance/${g2.head_sha}`));
      eq(
        [pv.pushed_by?.login, pv.on_behalf_of?.login],
        [bob.name, "acceptance"],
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
      // #b leaves (CI_FAILURE, auto-merge off); #c is rebuilt on #a's group.
      const gc2 = await wait(
        queue,
        (q) =>
          q.entries.length === 2 &&
          q.entries[1]?.merge_group?.base_sha === ga.head_sha,
        "#c rebuilt",
      ).then((q) => must(q.entries[1], "#c's entry").merge_group!);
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
      await ci(ga.head_sha, "success");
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
      const log = await ok<LogEntry[]>("GET", api("/log"));
      const made = log.find(
        (e) =>
          e.ref ===
            `refs/heads/gh-readonly-queue/main/pr-${p.number}-${p.head.sha}` &&
          e.old === "0".repeat(40),
      );
      eq(
        [made?.new, made?.agent],
        [g.head_sha, bob.name],
        "the group's ref, by the enqueuer",
      );
      eq(
        log.find((e) => e.ref === "refs/heads/main")?.old,
        base,
        "main moved from its tip",
      );
    },
  );

  await check("merge queue: dequeue, and the routes' subrequests", async () => {
    // MERGE again: the group is a new commit whose required check nobody posts until after the
    // DELETE, so the entry can't land first (under REBASE its group is the already-green head).
    await ok("PUT", api("/branches/main/protection"), {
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
    const put = await call<Entry>("PUT", v3(`/pulls/${d.number}/queue`), {
      auth: bearer(bob),
      body: {},
    });
    eq(put.status, 200, `enqueue ${put.text}`);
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
    eq(del.status, 200, `dequeue ${del.text}`);
    budget(del, "DELETE queue");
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
    budget(r, "GET pull", 16);
  });
}
