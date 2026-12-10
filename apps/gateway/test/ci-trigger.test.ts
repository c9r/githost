// Triggering (src/ci/trigger.ts): the `ci` queue's envelopes (MODEL.md §5) become dispatches.
// Envelopes are sent straight to the consumer here; the queue and router are platform's.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { repoStub } from "../src/env";
import { ciConsumer, dispatchFor, type Envelope, MAX_DISPATCHES } from "../src/ci/trigger";
import type { Dispatch } from "../src/ci/store";

const A = "a".repeat(40);
const B = "b".repeat(40);
const Z = "0".repeat(40);
let n = 0;
const repo = () => `acceptance/trig-${++n}-${Date.now()}`;

const push = (full: string, id: string, p: Record<string, unknown> = {}): Envelope => ({
  id,
  type: "push",
  action: null,
  repo: { full_name: full },
  actor: { login: "alice" },
  payload: { ref: "refs/heads/main", before: A, after: B, deleted: false, ...p },
});
const pr = (full: string, id: string, action: string): Envelope => ({
  id,
  type: "pull_request",
  action,
  repo: { full_name: full },
  actor: { login: "bob" },
  payload: { number: 7, pull_request: { number: 7, head: { ref: "feature", sha: B }, base: { ref: "main", sha: A } } },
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
  return { b: { queue: "githost-ci", messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, log };
}

function runner(ok = true) {
  const sent: Dispatch[] = [];
  return { sent, send: async (_: unknown, d: Dispatch) => (sent.push(d), ok) };
}

describe("dispatchFor", () => {
  it("push to a branch or tag runs; deletions and other refs don't", () => {
    expect(dispatchFor(push("acceptance/x", "e1"))).toEqual({ repo: "acceptance/x", event: "push", sha: B, ref: "refs/heads/main", before: A, actor: "alice" });
    expect(dispatchFor(push("acceptance/x", "e1", { ref: "refs/tags/v1", before: Z }))).toEqual({ repo: "acceptance/x", event: "push", sha: B, ref: "refs/tags/v1", before: Z, actor: "alice" });
    expect(dispatchFor(push("acceptance/x", "e1", { after: Z, deleted: true }))).toBeNull();
    expect(dispatchFor(push("acceptance/x", "e1", { ref: "refs/reviews/3" }))).toBeNull();
  });
  it("pull_request opened, synchronize, reopened run, with pr.action; others don't", () => {
    for (const action of ["opened", "synchronize", "reopened"])
      expect(dispatchFor(pr("acceptance/x", "e", action))).toEqual({
        repo: "acceptance/x",
        event: "pull_request",
        sha: B,
        ref: "refs/pull/7/head",
        actor: "bob",
        pr: { number: 7, baseRef: "main", baseSha: A, headRef: "feature", action },
      });
    const fresh = pr("acceptance/x", "e", "opened");
    (fresh.payload.pull_request as { base: { sha: unknown }; head: { ref: string } }).base.sha = null;
    (fresh.payload.pull_request as { head: { ref: string } }).head.ref = "refs/reviews/3";
    expect(dispatchFor(fresh)?.pr).toEqual({ number: 7, baseRef: "main", baseSha: Z, headRef: "refs/reviews/3", action: "opened" });
    for (const action of ["closed", "edited", "labeled"]) expect(dispatchFor(pr("acceptance/x", "e", action))).toBeNull();
    expect(dispatchFor({ ...push("acceptance/x", "e"), type: "issues" })).toBeNull();
  });
});

describe("ciConsumer", () => {
  it("dispatches pushes and PRs, acks what runs nothing", async () => {
    const r = repo();
    const { b, log } = batch([push(r, `${r}:1`), push(r, `${r}:2`, { after: Z, deleted: true }), pr(r, `${r}:3`, "opened"), { type: "githost.state" }]);
    const run = runner();
    await ciConsumer(b, env, run.send);
    expect(run.sent.map((d) => [d.event, d.sha, d.pr?.action ?? null])).toEqual([["push", B, null], ["pull_request", B, "opened"]]);
    // A flat name (today's acceptance repos) reaches the runner as owner/name.
    const flat = runner();
    await ciConsumer(batch([push(r.split("/")[1], `${r}:flat`)]).b, env, flat.send);
    expect(flat.sent[0].repo).toBe(r);
    expect(log.acked.sort()).toEqual([0, 1, 2, 3]);
    expect(log.retried).toEqual([]);
  });

  it("is idempotent on the event id: a redelivered event re-sends its first dispatch", async () => {
    const r = repo();
    const run = runner();
    await ciConsumer(batch([push(r, `${r}:9`)]).b, env, run.send);
    await ciConsumer(batch([push(r, `${r}:9`)]).b, env, run.send);
    expect(run.sent.length).toBe(2);
    expect(run.sent[1].dispatchId).toBe(run.sent[0].dispatchId);
  });

  it("retries when the runner refuses, and the retry carries the same dispatch", async () => {
    const r = repo();
    const down = runner(false);
    const first = batch([push(r, `${r}:5`)]);
    await ciConsumer(first.b, env, down.send);
    expect([first.log.acked, first.log.retried]).toEqual([[], [0]]);
    const up = runner();
    await ciConsumer(batch([push(r, `${r}:5`)]).b, env, up.send);
    expect(up.sent[0].dispatchId).toBe(down.sent[0].dispatchId);
  });

  it("stays within the subrequest budget: at most MAX_DISPATCHES per invocation, the rest retried", async () => {
    const bodies = Array.from({ length: 10 }, (_, i) => push(repo(), `ev-${Date.now()}-${i}`));
    const { b, log } = batch(bodies);
    const budget = new Budget(16, true);
    const counted = budgeted(env, budget, { REPO: "durable-object", REGISTRY: "durable-object", PACKS: "r2" });
    const run = { sent: [] as Dispatch[], send: async (_: unknown, d: Dispatch) => (budget.spend("runner"), run.sent.push(d), true) };
    await ciConsumer(b, counted, run.send);
    expect(run.sent.length).toBe(MAX_DISPATCHES);
    expect(log.acked.length).toBe(MAX_DISPATCHES);
    expect(log.retried.length).toBe(10 - MAX_DISPATCHES);
    expect(budget.used).toBeLessThanOrEqual(2 * MAX_DISPATCHES);
  });

  it("a dispatch registered twice gets the same run back", async () => {
    const r = repo();
    const stub = repoStub(env, r.split("/")[1]);
    const run = runner();
    await ciConsumer(batch([push(r, `${r}:1`)]).b, env, run.send);
    const reg = {
      repo: r,
      dispatchId: run.sent[0].dispatchId,
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      sha: B,
      ref: "refs/heads/main",
      event: "push",
      actor: "alice",
      jobs: [{ key: "build", name: "build", needs: [] }],
    };
    const one = (await stub.ci("register", reg)) as { runId: number; jobIds: Record<string, number> };
    const two = (await stub.ci("register", reg)) as { runId: number; jobIds: Record<string, number> };
    expect(two.runId).toBe(one.runId);
    expect(two.jobIds).toEqual(one.jobIds);
    const other = (await stub.ci("register", { ...reg, workflowPath: ".github/workflows/lint.yml", workflowName: "Lint" })) as { runId: number };
    expect(other.runId).not.toBe(one.runId);
  });
});
