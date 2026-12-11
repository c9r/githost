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
