// Triggering (src/ci/trigger.ts): the `ci` queue's envelopes (MODEL.md §5) become dispatches.
// Envelopes are sent straight to the consumer here; the queue and router are platform's.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { repoStub } from "../src/env";
import { CiStore, type Dispatch } from "../src/ci/store";
import { fakeBatch } from "./batch";
import {
  cancelFor,
  ciConsumer,
  dispatchFor,
  type Envelope,
  fromFork,
  MAX_REPOS,
} from "../src/ci/trigger";
import type { Repo } from "../src/repo";

const A = "a".repeat(40);
const B = "b".repeat(40);
const Z = "0".repeat(40);
let n = 0;
const repo = () => `acceptance/trig-${++n}-${Date.now()}`;

const push = (
  full: string,
  id: string,
  p: Record<string, unknown> = {},
): Envelope => ({
  id,
  type: "push",
  action: null,
  repo: { full_name: full },
  actor: { login: "alice" },
  payload: {
    ref: "refs/heads/main",
    before: A,
    after: B,
    deleted: false,
    ...p,
  },
});
const pr = (full: string, id: string, action: string): Envelope => ({
  id,
  type: "pull_request",
  action,
  repo: { full_name: full },
  actor: { login: "bob" },
  payload: {
    number: 7,
    pull_request: {
      number: 7,
      head: { ref: "feature", sha: B },
      base: { ref: "main", sha: A },
    },
  },
});

const QREF = `refs/heads/gh-readonly-queue/main/pr-7-${B}`;
const C = "c".repeat(40);
/** collab's merge queue event, in GitHub's `merge_group` shape. */
const group = (
  full: string,
  id: string,
  action: string,
  reason?: string,
): Envelope => ({
  id,
  type: "merge_group",
  action,
  repo: { full_name: full },
  actor: { login: "bob" },
  payload: {
    action,
    ...(reason !== undefined ? { reason } : {}),
    merge_group: {
      head_sha: C,
      head_ref: QREF,
      base_sha: A,
      base_ref: "refs/heads/main",
      head_commit: { id: C, message: "Merge pull request #7 from feature" },
    },
  },
});

function batch(bodies: unknown[]) {
  const log = { acked: [] as number[], retried: [] as number[] };
  const messages = bodies.map((body, i) => ({
    id: String(i),
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => log.acked.push(i),
    retry: () => log.retried.push(i),
  }));
  return { b: fakeBatch("githost-ci", messages), log };
}

/** What the repository's alarm would send now: its due dispatches, through `send` (null: taken). */
async function due(
  full: string,
  send: (d: Dispatch) => Promise<string | undefined> = async () => undefined,
  now = Date.now() + 1000,
) {
  const sent: Dispatch[] = [];
  await runInDurableObject(
    await constructed(repoStub(env, full)),
    (_: Repo, state) =>
      new CiStore(state.storage, env, full).retryDispatches(
        async (d) => (sent.push(d), send(d)),
        now,
      ),
  );
  return sent;
}

/** The first dispatch `due` sends, failing the test when none is due. */
async function firstDue(
  full: string,
  send?: (d: Dispatch) => Promise<string | undefined>,
  now?: number,
) {
  const [d] = await due(full, send, now);
  if (d === undefined) throw new Error(`no dispatch due for ${full}`);
  return d;
}

/** The pull request section of the dispatch for `ev`, failing the test when it has none. */
function prOf(ev: Parameters<typeof dispatchFor>[0]) {
  const p = dispatchFor(ev)?.pr;
  if (p === undefined) throw new Error("the dispatch has no pull request");
  return p;
}

describe("a pull request's title", () => {
  it("goes with the dispatch: the run's display_title, as on GitHub", () => {
    const ev = pr("acceptance/x", "t", "opened");
    expect("title" in prOf(ev)).toBe(false);
    Object.assign(ev.payload.pull_request as object, {
      title: "Match queries without diacritics",
    });
    expect(dispatchFor(ev)?.pr?.title).toBe("Match queries without diacritics");
  });
});

describe("fork pull requests", () => {
  it("a head in another repository is a fork: event payloads mark it, REST names another repository", () => {
    expect(fromFork("acceptance/x", undefined)).toBe(false);
    // null: the fork was deleted (its code still is a fork's); absent: the same repository.
    expect(fromFork("acceptance/x", null)).toBe(true);
    expect(fromFork("acceptance/x", { full_name: "Acceptance/X" })).toBe(false);
    expect(
      fromFork("acceptance/x", { full_name: "acceptance/x", fork: true }),
    ).toBe(true);
    expect(fromFork("acceptance/x", { full_name: "mallory/x" })).toBe(true);
    const ev = pr("acceptance/x", "e", "opened");
    (ev.payload.pull_request as { head: Record<string, unknown> }).head.repo = {
      full_name: "mallory/x",
      fork: true,
    };
    expect(dispatchFor(ev)?.pr?.fork).toBe(true);
    const gone = pr("acceptance/x", "g", "reopened");
    (gone.payload.pull_request as { head: Record<string, unknown> }).head.repo =
      null;
    expect(dispatchFor(gone)?.pr).toMatchObject({ fork: true });
    // The author goes with it: approval is decided on them, live (store.ts holdsFork); author_association doesn't.
    expect(dispatchFor(ev)?.pr).toMatchObject({ fork: true, author: "bob" });
    Object.assign(ev.payload.pull_request as object, {
      user: { login: "mallory" },
      author_association: "NONE",
    });
    expect(dispatchFor(ev)?.pr).toEqual(
      expect.objectContaining({ fork: true, author: "mallory" }),
    );
    expect("association" in prOf(ev)).toBe(false);
    expect("fork" in prOf(pr("acceptance/x", "e", "opened"))).toBe(false);
  });
});

describe("dispatchFor", () => {
  it("push to a branch or tag runs; deletions and other refs don't", () => {
    expect(dispatchFor(push("acceptance/x", "e1"))).toEqual({
      repo: "acceptance/x",
      event: "push",
      sha: B,
      ref: "refs/heads/main",
      before: A,
      actor: "alice",
    });
    expect(
      dispatchFor(
        push("acceptance/x", "e1", { ref: "refs/tags/v1", before: Z }),
      ),
    ).toEqual({
      repo: "acceptance/x",
      event: "push",
      sha: B,
      ref: "refs/tags/v1",
      before: Z,
      actor: "alice",
    });
    expect(
      dispatchFor(push("acceptance/x", "e1", { after: Z, deleted: true })),
    ).toBeUndefined();
    // What a job's GITHUB_TOKEN pushes or opens starts nothing (no loops), as on GitHub.
    expect(
      dispatchFor({
        ...push("acceptance/x", "e1"),
        actor: { login: "github-actions" },
      }),
    ).toBeUndefined();
    expect(
      dispatchFor({
        ...pr("acceptance/x", "e1", "opened"),
        actor: { login: "github-actions" },
      }),
    ).toBeUndefined();
    expect(
      dispatchFor(push("acceptance/x", "e1", { ref: "refs/reviews/3" })),
    ).toBeUndefined();
  });

  it("a push whose tip the engine found without workflow files starts no runner; unknown still does", () => {
    expect(
      dispatchFor(push("acceptance/x", "e1", { has_workflows: false })),
    ).toBeUndefined();
    expect(
      dispatchFor(push("acceptance/x", "e1", { has_workflows: true }))?.sha,
    ).toBe(B);
    // Absent (a merge, a release's tag, past the engine's tips): dispatched as before.
    expect(dispatchFor(push("acceptance/x", "e1"))?.sha).toBe(B);
  });
  it("a push event past its push's first refs that start runs (workflows_skipped) starts none", () => {
    expect(
      dispatchFor(
        push("acceptance/x", "e1", {
          has_workflows: true,
          workflows_skipped: true,
        }),
      ),
    ).toBeUndefined();
  });
  it("pull_request opened, synchronize, reopened run, with pr.action; others don't", () => {
    for (const action of ["opened", "synchronize", "reopened"])
      expect(dispatchFor(pr("acceptance/x", "e", action))).toEqual({
        repo: "acceptance/x",
        event: "pull_request",
        sha: B,
        ref: "refs/pull/7/head",
        actor: "bob",
        pr: {
          number: 7,
          baseRef: "main",
          baseSha: A,
          headRef: "feature",
          action,
        },
      });
    const fresh = pr("acceptance/x", "e", "opened");
    (
      fresh.payload.pull_request as {
        base: { sha: unknown };
        head: { ref: string };
      }
    ).base.sha = null;
    (fresh.payload.pull_request as { head: { ref: string } }).head.ref =
      "refs/reviews/3";
    expect(dispatchFor(fresh)?.pr).toEqual({
      number: 7,
      baseRef: "main",
      baseSha: Z,
      headRef: "refs/reviews/3",
      action: "opened",
    });
    for (const action of ["closed", "edited", "labeled"])
      expect(dispatchFor(pr("acceptance/x", "e", action))).toBeUndefined();
    expect(
      dispatchFor({ ...push("acceptance/x", "e"), type: "issues" }),
    ).toBeUndefined();
  });
});

describe("merge_group", () => {
  it("checks_requested dispatches the group's head on its ref, with the base; destroyed cancels, never dispatches", () => {
    expect(dispatchFor(group("acceptance/x", "g", "checks_requested"))).toEqual(
      {
        repo: "acceptance/x",
        event: "merge_group",
        sha: C,
        ref: QREF,
        actor: "bob",
        mergeGroup: { baseRef: "refs/heads/main", baseSha: A },
      },
    );
    expect(
      dispatchFor(group("acceptance/x", "g", "destroyed", "merged")),
    ).toBeUndefined();
    expect(
      cancelFor(group("acceptance/x", "g", "destroyed", "dequeued")),
    ).toEqual({ ref: QREF });
    expect(
      cancelFor(group("acceptance/x", "g", "checks_requested")),
    ).toBeUndefined();
    expect(cancelFor(push("acceptance/x", "p"))).toBeUndefined();
  });

  const reg = (
    r: string,
    dispatchId: string,
    workflowPath = ".github/workflows/ci.yml",
  ) => ({
    repo: r,
    dispatchId,
    workflowPath,
    workflowName: "CI",
    sha: C,
    ref: QREF,
    event: "merge_group",
    actor: "bob",
    jobs: [{ key: "gate", name: "gate", needs: [] }],
    title: "Merge pull request #7 from feature",
  });
  type Reg = {
    runId: number;
    jobIds: Record<string, number>;
    cancelled: boolean;
  };
  type Run = {
    status: string;
    conclusion: string | null;
    display_title: string;
    event: string;
    head_branch: string;
  };

  it("destroyed cancels the group's running runs and ends a dispatch no runner took", async () => {
    const r = repo();
    const stub = await constructed(repoStub(env, r));
    await ciConsumer(batch([group(r, `${r}:g1`, "checks_requested")]).b, env);
    const d = await firstDue(r);
    expect([d.event, d.ref, d.mergeGroup]).toEqual([
      "merge_group",
      QREF,
      { baseRef: "refs/heads/main", baseSha: A },
    ]);
    const one = (await stub.ci("register", reg(r, d.dispatchId))) as Reg;
    const run = (await stub.ci("getRun", { id: one.runId })) as Run;
    expect([run.event, run.display_title, run.head_branch]).toEqual([
      "merge_group",
      "Merge pull request #7 from feature",
      QREF.slice("refs/heads/".length),
    ]);
    // A second group, not yet taken by a runner, on another ref: untouched by the first's end.
    await ciConsumer(
      batch([
        {
          ...group(r, `${r}:g2`, "checks_requested"),
          payload: {
            merge_group: {
              head_sha: B,
              head_ref: `${QREF}-2`,
              base_sha: A,
              base_ref: "refs/heads/main",
            },
          },
        },
      ]).b,
      env,
    );
    const { b, log } = batch([group(r, `${r}:g3`, "destroyed", "invalidated")]);
    await ciConsumer(b, env);
    expect(log.acked).toEqual([0]);
    // The runner learns from its next callback, as with the API's cancel.
    const upd = (await stub.ci("jobUpdate", {
      repo: r,
      id: one.jobIds.gate,
      update: { status: "in_progress", steps: [] },
    })) as { cancel?: boolean };
    expect(upd.cancel).toBe(true);
    expect((await due(r)).map((x) => x.ref)).toEqual([`${QREF}-2`]);
    // Redelivered: harmless.
    await ciConsumer(
      batch([group(r, `${r}:g3`, "destroyed", "invalidated")]).b,
      env,
    );
  });

  it("a group destroyed while a runner has its dispatch: what it registers ends cancelled, nothing runs", async () => {
    const r = repo();
    const stub = await constructed(repoStub(env, r));
    await ciConsumer(batch([group(r, `${r}:g1`, "checks_requested")]).b, env);
    const d = await firstDue(r);
    await ciConsumer(
      batch([group(r, `${r}:g2`, "destroyed", "dequeued")]).b,
      env,
    );
    const late = (await stub.ci("register", reg(r, d.dispatchId))) as Reg;
    expect(late.cancelled).toBe(true);
    const run = (await stub.ci("getRun", { id: late.runId })) as Run;
    expect([run.status, run.conclusion]).toEqual(["completed", "cancelled"]);
  });
});

describe("ciConsumer", () => {
  it("records pushes and PRs as dispatches due now, arms the alarm, acks every message", async () => {
    const r = repo();
    await constructed(repoStub(env, r));
    const { b, log } = batch([
      push(r, `${r}:1`),
      push(r, `${r}:2`, { after: Z, deleted: true }),
      pr(r, `${r}:3`, "opened"),
      { type: "githost.state" },
    ]);
    await ciConsumer(b, env);
    expect(log.acked.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    expect(log.retried).toEqual([]);
    const alarm = await runInDurableObject(
      await constructed(repoStub(env, r)),
      (_: Repo, state) => state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now());
    const sent = await due(r);
    expect(sent.map((d) => [d.event, d.sha, d.pr?.action ?? null])).toEqual([
      ["push", B, null],
      ["pull_request", B, "opened"],
    ]);
    // Sent once: nothing is due after the runner took them.
    expect(await due(r)).toEqual([]);
  });

  it("a flat name (an acceptance repository) is dispatched as owner/name", async () => {
    const r = repo();
    await constructed(repoStub(env, r));
    await ciConsumer(
      batch([push(r.slice("acceptance/".length), `${r}:flat`)]).b,
      env,
    );
    const d = await firstDue(r);
    expect(d.repo).toBe(r);
  });

  it("is idempotent on the event id: a redelivered event makes no second dispatch", async () => {
    const r = repo();
    await constructed(repoStub(env, r));
    await ciConsumer(batch([push(r, `${r}:9`)]).b, env);
    await ciConsumer(batch([push(r, `${r}:9`)]).b, env);
    expect((await due(r)).length).toBe(1);
  });

  it("while no runner is up the dispatch stays queued and is retried with the same id", async () => {
    const r = repo();
    await constructed(repoStub(env, r));
    const first = batch([push(r, `${r}:5`)]);
    await ciConsumer(first.b, env);
    expect([first.log.acked, first.log.retried]).toEqual([[0], []]);
    const tried = await firstDue(
      r,
      async () => "the runner answered 503: starting",
    );
    expect(await due(r)).toEqual([]); // backing off
    const later = await firstDue(r, async () => undefined, Date.now() + 60_000);
    expect(later.dispatchId).toBe(tried.dispatchId);
  });

  it("stays within the subrequest budget: one DO call per repository, at most MAX_REPOS, the rest retried", async () => {
    const repos = Array.from({ length: MAX_REPOS + 4 }, () => repo());
    // Two events for the first repository: still one call.
    const [r0] = repos;
    if (r0 === undefined) throw new Error("no repositories");
    const bodies = [
      ...repos.map((r, i) => push(r, `${r}:${i}`)),
      push(r0, `${r0}:again`),
    ];
    const { b, log } = batch(bodies);
    const budget = new Budget(16, true);
    const counted = budgeted(env, budget, {
      REPO: "durable-object",
      REGISTRY: "durable-object",
      packs: "r2",
    });
    await ciConsumer(b, counted);
    expect(budget.used).toBe(MAX_REPOS);
    expect(log.acked.length).toBe(MAX_REPOS + 1);
    expect(log.retried.length).toBe(4);
  });

  it("a workflow registered twice for one dispatch gets the same run back; a re-run's registration makes the next attempt", async () => {
    const r = repo();
    const stub = await constructed(repoStub(env, r));
    await ciConsumer(batch([push(r, `${r}:1`)]).b, env);
    const d = await firstDue(r);
    const reg = {
      repo: r,
      dispatchId: d.dispatchId,
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      sha: B,
      ref: "refs/heads/main",
      event: "push",
      actor: "alice",
      jobs: [{ key: "build", name: "build", needs: [] }],
    };
    type Reg = {
      runId: number;
      attempt: number;
      jobIds: Record<string, number>;
    };
    const one = (await stub.ci("register", reg)) as Reg;
    const two = (await stub.ci("register", reg)) as Reg;
    expect(two.runId).toBe(one.runId);
    expect(two.jobIds).toEqual(one.jobIds);
    const other = (await stub.ci("register", {
      ...reg,
      workflowPath: ".github/workflows/lint.yml",
      workflowName: "Lint",
    })) as Reg;
    expect(other.runId).not.toBe(one.runId);
    // Finish it, re-run it: the re-run's dispatch registers attempt 2, and again gets attempt 2.
    await stub.ci("jobUpdate", {
      repo: r,
      id: one.jobIds.build,
      update: { status: "completed", conclusion: "success", steps: [] },
    });
    const rr = (await stub.ci("rerun", {
      repo: r,
      id: one.runId,
      failedOnly: false,
      actor: { login: "alice", type: "User" },
    })) as { dispatch: Dispatch };
    const next = {
      ...reg,
      dispatchId: rr.dispatch.dispatchId,
      runId: one.runId,
    };
    const a2 = (await stub.ci("register", next)) as Reg;
    expect([a2.runId, a2.attempt]).toEqual([one.runId, 2]);
    expect(a2.jobIds.build).not.toBe(one.jobIds.build);
    const a2again = (await stub.ci("register", next)) as Reg;
    expect([a2again.attempt, a2again.jobIds]).toEqual([2, a2.jobIds]);
  });
});
