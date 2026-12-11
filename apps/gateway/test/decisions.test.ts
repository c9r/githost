// Standing delegation rules share the Repo DO's one alarm (repo.ts alarm()): the rule warnings
// arm it only when sooner, and re-arm after everything else ran, so CI's watchdog and pack
// collection keep their times. The API end to end is in tests/api/delegation.mjs.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { STALL_MS } from "../src/ci/store";

const DAY = 86_400_000;
let n = 0;
const fresh = () => repoStub(env, `dec-unit-${++n}-${Date.now()}`);

async function rule(stub: ReturnType<typeof fresh>, expiresIn: number) {
  await runInDurableObject(stub, (_: Repo, state) => {
    state.storage.sql.exec(
      "INSERT INTO decision_rules (delegator_id, delegator_login, delegate_id, delegate_login, kinds, refs, expires_at, created_at) VALUES (1, 'lee', 2, 'kim', '[\"merge\"]', '[]', ?, ?)",
      Date.now() + expiresIn,
      Date.now(),
    );
  });
}
const warned = (stub: ReturnType<typeof fresh>) =>
  runInDurableObject(stub, (_: Repo, state) => state.storage.sql.exec<{ warned: number }>("SELECT warned FROM decision_rules").one().warned);
const alarmAt = (stub: ReturnType<typeof fresh>) => runInDurableObject(stub, (_: Repo, state) => state.storage.getAlarm());

async function register(stub: ReturnType<typeof fresh>) {
  const reg = (await stub.ci("register", {
    repo: "acceptance/x", dispatchId: crypto.randomUUID(), workflowPath: ".github/workflows/ci.yml", workflowName: "CI",
    sha: "a".repeat(40), ref: "refs/heads/main", event: "push", actor: "alice", jobs: [{ key: "build", name: "build", needs: [] }],
  })) as { runId: number; jobIds: Record<string, number> };
  await stub.ci("jobUpdate", { repo: "acceptance/x", id: reg.jobIds.build, update: { status: "in_progress", steps: [] } });
}

describe("standing rules and the Repo DO's alarm", () => {
  it("a rule lapsing within 7 days warns on the alarm, and CI's watchdog keeps its earlier time", async () => {
    const stub = fresh();
    await register(stub);
    const ci = await alarmAt(stub);
    expect(ci).not.toBeNull();
    await rule(stub, 3 * DAY);
    await runInDurableObject(stub, (_: Repo, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await warned(stub)).toBe(1);
    // Next: CI's watchdog (≈ STALL_MS), not the rule's 1-day warning two days out.
    const at = await alarmAt(stub);
    expect(at).not.toBeNull();
    expect(at! - Date.now()).toBeLessThanOrEqual(STALL_MS + 60_000);
  });

  it("a far rule doesn't hold CI back: registering a run arms the alarm sooner", async () => {
    const stub = fresh();
    await rule(stub, 30 * DAY);
    await runInDurableObject(stub, (_: Repo, state) => state.storage.setAlarm(Date.now() + 23 * DAY));
    await register(stub);
    const at = await alarmAt(stub);
    expect(at! - Date.now()).toBeLessThanOrEqual(STALL_MS + 60_000);
    expect(await warned(stub)).toBe(0);
  });

  it("an expired rule is removed by the alarm", async () => {
    const stub = fresh();
    await rule(stub, -1000);
    await runInDurableObject(stub, (_: Repo, state) => state.storage.setAlarm(Date.now()));
    await runDurableObjectAlarm(stub);
    const left = await runInDurableObject(stub, (_: Repo, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decision_rules").one().n);
    expect(left).toBe(0);
  });
});

// Auto-merge queued by an approved merge decision re-checks it inside the merge's transaction
// (pulls/store.ts mergePull): a retarget between queueing and merging (here: a base the
// self-approval isn't allowed on) refuses the merge, while a person's own merge isn't held by it.
describe("a decision's auto-merge, at the merge", () => {
  const H = "b".repeat(40);
  async function seed(stub: ReturnType<typeof fresh>) {
    await runInDurableObject(stub, (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, author_id, state, head, revision, created_at, updated_at, auto_merge) VALUES (1, 't', 'refs/heads/main', 'bot1', 'agent', 10, 'open', ?, 1, ?, ?, ?)",
        H, now, now, JSON.stringify({ by: "bot1", byKind: "agent", id: 10, method: "merge", decision: 1, approvedHead: H }),
      );
      sql.exec("INSERT INTO issues (number, pull, title, author, author_kind, created_at, updated_at) VALUES (1, 1, 't', 'bot1', 'agent', ?, ?)", now, now);
      sql.exec(
        `INSERT INTO decisions (id, kind, subject, state, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, holder_id, holder_login, holder_type,
           decided_by_id, decided_by_login, decided_by_type, head, self_approval, created_at, updated_at)
         VALUES (1, 'merge', 1, 'approved', 10, 'bot1', 'Bot', 1, 'lee', 10, 'bot1', 'Bot', 10, 'bot1', 'Bot', ?, 1, ?, ?)`,
        H, now, now,
      );
      sql.exec("INSERT INTO decision_hops (decision, seq, from_id, from_login, to_id, to_login, to_type, at) VALUES (1, 1, 1, 'lee', 10, 'bot1', 'Bot', ?)", now);
    });
  }
  const merge = (stub: ReturnType<typeof fresh>, auto: boolean) =>
    runInDurableObject(stub, (r: Repo) =>
      r.merge({ repo: "acceptance/x", name: "bot1", kind: "agent", id: 10 }, 1, {
        head: H, old: "0".repeat(40), merged: "c".repeat(40), method: "merge", requireApproval: false, who: { name: "bot1", admin: false, auto },
      }),
    );

  it("refuses auto-merge when the approval no longer holds on the base", async () => {
    const stub = fresh();
    await seed(stub);
    const out = await merge(stub, true);
    expect(out.error).toBe("blocked");
    expect(out.blockers?.[0]?.reason).toBe("decision no longer holds");
    expect(out.review?.state).toBe("open");
  });
});

// Run approval (step 3; ci/store.ts approve → repo/decisions.ts approveRun). Invariants:
// R1 the pull request's author never approves its fork's run, nor the author's Bots, nor a Bot
//    author's owner, delegated or not; R2 a refusal settles nothing; R3 the holder's approval
//    settles the decision with its chain; R4 any other approver settles it directly, with no
//    chain. R5 (no role raised: a reader delegate is refused by the route's write check) and
//    R6 (approving through /decisions → 409) are end to end in tests/api/ci.mjs.
describe("run approval: the author rule and settling", () => {
  async function seedRun(stub: ReturnType<typeof fresh>, author: { login: string; kind: string; id: number; owner: string | null }, holder: { id: number; login: string; type: string }) {
    await runInDurableObject(stub, (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, author_id, author_owner, state, head, revision, created_at, updated_at) VALUES (5, 't', 'refs/heads/main', ?, ?, ?, ?, 'open', ?, 1, ?, ?)",
        author.login, author.kind, author.id, author.owner, "d".repeat(40), now, now,
      );
      sql.exec(
        `INSERT INTO decisions (id, kind, subject, state, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, holder_id, holder_login, holder_type, created_at, updated_at)
         VALUES (1, 'run_approval', 77, 'open', ?, ?, ?, 1, 'lee', ?, ?, ?, ?, ?)`,
        author.id, author.login, author.kind === "agent" ? "Bot" : "User", holder.id, holder.login, holder.type, now, now,
      );
      if (holder.id !== 1) sql.exec("INSERT INTO decision_hops (decision, seq, from_id, from_login, to_id, to_login, to_type, at) VALUES (1, 1, 1, 'lee', ?, ?, ?, ?)", holder.id, holder.login, holder.type, now);
    });
  }
  const approve = (stub: ReturnType<typeof fresh>, who: { id: number; login: string; type: string; owner?: string | null }) =>
    runInDurableObject(stub, async (_: Repo, state) => {
      const { approveRun } = await import("../src/repo/decisions");
      const refused = approveRun(state.storage.sql, 77, 5, who, Date.now());
      const d = state.storage.sql.exec<{ state: string; by: string | null }>("SELECT state, decided_by_login AS by FROM decisions WHERE id = 1").one();
      return { refused, state: d.state, by: d.by };
    });

  it("R1/R2: a Bot author's owner, delegated the approval, is refused and nothing settles", async () => {
    const stub = fresh();
    await seedRun(stub, { login: "anabot", kind: "agent", id: 20, owner: "ana" }, { id: 21, login: "ana", type: "User" });
    const out = await approve(stub, { id: 21, login: "ana", type: "User" });
    expect(out.refused).toMatch(/can't approve its own run/);
    expect([out.state, out.by]).toEqual(["open", null]);
  });

  it("R1: a human author's Bot is refused; so is the author", async () => {
    const stub = fresh();
    await seedRun(stub, { login: "ana", kind: "human", id: 21, owner: null }, { id: 1, login: "lee", type: "User" });
    expect((await approve(stub, { id: 20, login: "anabot", type: "Bot", owner: "ana" })).refused).toBeTruthy();
    expect((await approve(stub, { id: 21, login: "ana", type: "User" })).refused).toBeTruthy();
    expect((await approve(stub, { id: 21, login: "ana", type: "User" })).state).toBe("open");
  });

  it("R3: the delegate holding it settles it, with the chain; R4: another writer answers it directly", async () => {
    const stub = fresh();
    await seedRun(stub, { login: "rita", kind: "human", id: 30, owner: null }, { id: 40, login: "dlg", type: "User" });
    const out = await approve(stub, { id: 40, login: "dlg", type: "User" });
    expect([out.refused, out.state, out.by]).toEqual([null, "approved", "dlg"]);
    const other = fresh();
    await seedRun(other, { login: "rita", kind: "human", id: 30, owner: null }, { id: 40, login: "dlg", type: "User" });
    const o2 = await approve(other, { id: 50, login: "kim", type: "User" });
    expect([o2.refused, o2.state, o2.by]).toEqual([null, "approved", "kim"]);
  });
});
