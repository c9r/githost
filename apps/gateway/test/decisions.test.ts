// The Repo DO's one alarm is shared (repo.ts alarm()): CI's watchdog, pack collection and
// sweeps each arm it only when sooner, so none holds another back. Delegation end to end is in
// tests/api/delegation.ts.
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { STALL_MS } from "../src/ci/store";
import { setRepoIdentity } from "../src/events/emit";

const DAY = 86_400_000;
let n = 0;
const fresh = async () =>
  await constructed(repoStub(env, `dec-unit-${++n}-${Date.now()}`));
const alarmAt = (stub: Awaited<ReturnType<typeof fresh>>) =>
  runInDurableObject(stub, (_: Repo, state) => state.storage.getAlarm());

async function register(stub: Awaited<ReturnType<typeof fresh>>) {
  // A repository CI runs in has its identity (initRepo sets it): the alarm names it from there.
  await runInDurableObject(stub, (_: Repo, state) =>
    setRepoIdentity(state.storage.sql, { full_name: "acceptance/x" }),
  );
  const reg = (await stub.ci("register", {
    repo: "acceptance/x",
    dispatchId: crypto.randomUUID(),
    workflowPath: ".github/workflows/ci.yml",
    workflowName: "CI",
    sha: "a".repeat(40),
    ref: "refs/heads/main",
    event: "push",
    actor: "alice",
    jobs: [{ key: "build", name: "build", needs: [] }],
  })) as { runId: number; jobIds: Record<string, number> };
  await stub.ci("jobUpdate", {
    repo: "acceptance/x",
    id: reg.jobIds.build,
    update: { status: "in_progress", steps: [] },
  });
}

describe("the Repo DO's shared alarm", () => {
  it("a far alarm doesn't hold CI back: registering a run arms it sooner", async () => {
    const stub = await fresh();
    await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.setAlarm(Date.now() + 23 * DAY),
    );
    await register(stub);
    const at = await alarmAt(stub);
    expect(at! - Date.now()).toBeLessThanOrEqual(STALL_MS + 60_000);
  });

  it("the alarm runs and re-arms CI's watchdog", async () => {
    const stub = await fresh();
    await register(stub);
    await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.setAlarm(Date.now()),
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const at = await alarmAt(stub);
    expect(at).not.toBeNull();
    expect(at! - Date.now()).toBeLessThanOrEqual(STALL_MS + 60_000);
  });
});

// Auto-merge queued by an approved merge decision re-checks it inside the merge's transaction
// (pulls/store.ts mergePull): an approval that no longer holds (here: seeded as the author's
// own, which canDecide refuses) refuses the merge.
describe("a decision's auto-merge, at the merge", () => {
  const H = "b".repeat(40);
  async function seed(stub: Awaited<ReturnType<typeof fresh>>) {
    await runInDurableObject(stub, (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, author_id, state, head, revision, created_at, updated_at, auto_merge) VALUES (1, 't', 'refs/heads/main', 'bot1', 'agent', 10, 'open', ?, 1, ?, ?, ?)",
        H,
        now,
        now,
        JSON.stringify({
          by: "bot1",
          byKind: "agent",
          id: 10,
          method: "merge",
          decision: 1,
          approvedHead: H,
        }),
      );
      sql.exec(
        "INSERT INTO issues (number, pull, title, author, author_kind, created_at, updated_at) VALUES (1, 1, 't', 'bot1', 'agent', ?, ?)",
        now,
        now,
      );
      sql.exec(
        `INSERT INTO decisions (id, kind, subject, state, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, holder_id, holder_login, holder_type,
           decided_by_id, decided_by_login, decided_by_type, head, created_at, updated_at)
         VALUES (1, 'merge', 1, 'approved', 10, 'bot1', 'Bot', 1, 'lee', 10, 'bot1', 'Bot', 10, 'bot1', 'Bot', ?, ?, ?)`,
        H,
        now,
        now,
      );
      sql.exec(
        "INSERT INTO decision_hops (decision, seq, from_id, from_login, to_id, to_login, to_type, at) VALUES (1, 1, 1, 'lee', 10, 'bot1', 'Bot', ?)",
        now,
      );
    });
  }
  const merge = (stub: Awaited<ReturnType<typeof fresh>>, auto: boolean) =>
    runInDurableObject(stub, (r: Repo) =>
      r.merge(
        { repo: "acceptance/x", name: "bot1", kind: "agent", id: 10 },
        1,
        {
          head: H,
          old: "0".repeat(40),
          merged: "c".repeat(40),
          method: "merge",
          requireApproval: false,
          who: { name: "bot1", admin: false, auto },
        },
      ),
    );

  it("refuses auto-merge when the approval no longer holds on the base", async () => {
    const stub = await fresh();
    await seed(stub);
    const out = await merge(stub, true);
    expect(out.error).toBe("blocked");
    expect(out.blockers?.[0]?.reason).toBe("decision no longer holds");
    expect(out.review?.state).toBe("open");
  });
});

// Run approval (step 3; ci/store.ts approve → repo/decisions.ts approveRun). Invariants:
// R1 the pull request's author never approves its fork's run, nor the author's own Bots,
//    delegated or not (a Bot author's owner may: R1'); R2 a refusal settles nothing; R3 the holder's approval
//    settles the decision with its chain; R4 any other approver settles it directly, with no
//    chain. R5 (no role raised: a reader delegate is refused by the route's write check) and
//    R6 (approving through /decisions → 409) are end to end in tests/api/ci.ts.
describe("run approval: the author rule and settling", () => {
  async function seedRun(
    stub: Awaited<ReturnType<typeof fresh>>,
    author: { login: string; kind: string; id: number; owner: string | null },
    holder: { id: number; login: string; type: string },
  ) {
    await runInDurableObject(stub, (_: Repo, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, author_id, author_owner, state, head, revision, created_at, updated_at) VALUES (5, 't', 'refs/heads/main', ?, ?, ?, ?, 'open', ?, 1, ?, ?)",
        author.login,
        author.kind,
        author.id,
        author.owner,
        "d".repeat(40),
        now,
        now,
      );
      sql.exec(
        `INSERT INTO decisions (id, kind, subject, state, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, holder_id, holder_login, holder_type, created_at, updated_at)
         VALUES (1, 'run_approval', 77, 'open', ?, ?, ?, 1, 'lee', ?, ?, ?, ?, ?)`,
        author.id,
        author.login,
        author.kind === "agent" ? "Bot" : "User",
        holder.id,
        holder.login,
        holder.type,
        now,
        now,
      );
      if (holder.id !== 1)
        sql.exec(
          "INSERT INTO decision_hops (decision, seq, from_id, from_login, to_id, to_login, to_type, at) VALUES (1, 1, 1, 'lee', ?, ?, ?, ?)",
          holder.id,
          holder.login,
          holder.type,
          now,
        );
    });
  }
  const approve = (
    stub: Awaited<ReturnType<typeof fresh>>,
    who: { id: number; login: string; type: string; owner?: string | null },
  ) =>
    runInDurableObject(stub, async (_: Repo, state) => {
      const { approveRun } = await import("../src/repo/decisions");
      const refused = approveRun(state.storage.sql, 77, 5, who, Date.now());
      const d = state.storage.sql
        .exec<{ state: string; by: string | null }>(
          "SELECT state, decided_by_login AS by FROM decisions WHERE id = 1",
        )
        .one();
      return { refused, state: d.state, by: d.by };
    });

  it("R1': a Bot author's owner, delegated the approval, approves the run and settles it", async () => {
    const stub = await fresh();
    await seedRun(
      stub,
      { login: "anabot", kind: "agent", id: 20, owner: "ana" },
      { id: 21, login: "ana", type: "User" },
    );
    const out = await approve(stub, { id: 21, login: "ana", type: "User" });
    expect([out.refused, out.state, out.by]).toEqual([null, "approved", "ana"]);
  });

  it("R1/R2: the author's own Bot, delegated the approval, is refused and nothing settles", async () => {
    const stub = await fresh();
    await seedRun(
      stub,
      { login: "ana", kind: "user", id: 21, owner: null },
      { id: 20, login: "anabot", type: "Bot" },
    );
    const out = await approve(stub, {
      id: 20,
      login: "anabot",
      type: "Bot",
      owner: "ana",
    });
    expect(out.refused).toMatch(/can't approve its own run/);
    expect([out.state, out.by]).toEqual(["open", null]);
  });

  it("R1: a human author's Bot is refused; so is the author", async () => {
    const stub = await fresh();
    await seedRun(
      stub,
      { login: "ana", kind: "user", id: 21, owner: null },
      { id: 1, login: "lee", type: "User" },
    );
    expect(
      (
        await approve(stub, {
          id: 20,
          login: "anabot",
          type: "Bot",
          owner: "ana",
        })
      ).refused,
    ).toBeTruthy();
    expect(
      (await approve(stub, { id: 21, login: "ana", type: "User" })).refused,
    ).toBeTruthy();
    expect(
      (await approve(stub, { id: 21, login: "ana", type: "User" })).state,
    ).toBe("open");
  });

  it("R3: the delegate holding it settles it, with the chain; R4: another writer answers it directly", async () => {
    const stub = await fresh();
    await seedRun(
      stub,
      { login: "rita", kind: "user", id: 30, owner: null },
      { id: 40, login: "dlg", type: "User" },
    );
    const out = await approve(stub, { id: 40, login: "dlg", type: "User" });
    expect([out.refused, out.state, out.by]).toEqual([null, "approved", "dlg"]);
    const other = await fresh();
    await seedRun(
      other,
      { login: "rita", kind: "user", id: 30, owner: null },
      { id: 40, login: "dlg", type: "User" },
    );
    const o2 = await approve(other, { id: 50, login: "kim", type: "User" });
    expect([o2.refused, o2.state, o2.by]).toEqual([null, "approved", "kim"]);
  });
});
