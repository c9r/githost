// The runner's credentials (src/ci/dispatchtoken.ts) and the Repo DO's check of what a dispatch
// token may name (dispatchScope in src/ci/store.ts). The routes' wiring is in tests/api/ci.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  claimsOf,
  mintDispatchToken,
  runnerSecret,
  verifyDispatchToken,
  MAX_DISPATCH_TOKEN_MS,
} from "../src/ci/dispatchtoken";
import { dispatchScope, ensureSchema, SCOPE_GRACE_MS } from "../src/ci/store";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

const E = { INTERNAL_SECRET: "k".repeat(64) };

describe("dispatch tokens", () => {
  it("verify for their repository and dispatch, until they expire; nothing else verifies", async () => {
    const t0 = 1_000_000;
    const tok = (await mintDispatchToken(E, "Ana/App", "d1", t0))!;
    expect(tok.startsWith("ghr_")).toBe(true);
    expect(await verifyDispatchToken(E, tok, t0 + 1)).toMatchObject({
      repo: "ana/app",
      d: "d1",
    });
    expect(
      await verifyDispatchToken(E, tok, t0 + MAX_DISPATCH_TOKEN_MS),
    ).toBeUndefined();
    expect(
      await verifyDispatchToken(
        { INTERNAL_SECRET: "j".repeat(64) },
        tok,
        t0 + 1,
      ),
    ).toBeUndefined();
    expect(await verifyDispatchToken({}, tok, t0 + 1)).toBeUndefined();
    const [body, mac] = tok.split(".");
    if (mac === undefined)
      throw new Error(`no "." in the dispatch token: ${tok}`);
    const forged = btoa(
      JSON.stringify({ v: 1, repo: "other/repo", d: "d1", exp: t0 + 10_000 }),
    ).replace(/=+$/, "");
    expect(
      await verifyDispatchToken(E, `ghr_${forged}.${mac}`, t0 + 1),
    ).toBeUndefined();
    expect(
      await verifyDispatchToken(E, `${body}.${mac.slice(0, -1)}A`, t0 + 1),
    ).toBeUndefined();
    expect(await mintDispatchToken({}, "ana/app", "d1")).toBeUndefined();
  });

  it("the runner's own secret is derived, and is neither INTERNAL_SECRET nor a token", async () => {
    const s = await runnerSecret(E);
    expect(s.length).toBeGreaterThanOrEqual(32);
    expect(s).not.toContain(E.INTERNAL_SECRET);
    expect(await verifyDispatchToken(E, s)).toBeUndefined();
    expect(await runnerSecret({})).toBe("");
    // A container's door: its dispatch's own secret, unlike the native runner's and any other dispatch's.
    const d1 = await runnerSecret(E, "d1");
    expect(d1.length).toBeGreaterThanOrEqual(32);
    expect(d1).toBe(await runnerSecret(E, "d1"));
    expect(new Set([s, d1, await runnerSecret(E, "d2")]).size).toBe(3);
  });
});

describe("dispatchScope", () => {
  it("allows only the dispatch's own jobs, runs and artifacts, while it is live", async () => {
    const stub = repoStub(env, "acceptance/scope-check");
    await runInDurableObject(stub, (_: Repo, state) => {
      const sql = state.storage.sql;
      ensureSchema(sql);
      const now = 10_000_000;
      const run = (id: number, d: string, status: string, updated: number) =>
        sql.exec(
          `INSERT INTO ci_runs (id, workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor, status, suite_id, created_at, updated_at, run_started_at, last_seen)
           VALUES (?, 1, ?, 1, ?, '{}', 'push', 'a', 'refs/heads/main', 'x', 'x', ?, 1, 0, ?, 0, 0)`,
          id,
          id,
          d,
          status,
          updated,
        );
      sql.exec(
        "INSERT INTO ci_dispatches (id, body, at, state, run_id) VALUES ('mine', '{}', 0, 'sent', NULL), ('theirs', '{}', 0, 'sent', NULL), ('rerun', '{}', 0, 'sent', 2), ('done', '{}', 0, 'sent', NULL)",
      );
      run(1, "mine", "in_progress", now);
      run(2, "theirs", "queued", now);
      run(3, "done", "completed", now - SCOPE_GRACE_MS - 1);
      sql.exec(
        "INSERT INTO ci_checks (id, kind, run_id, attempt, suite_id, head_sha, name, status, created_at, updated_at, creator) VALUES (11, 'job', 1, 1, 1, 'a', 'j', 'queued', 0, 0, 'x'), (12, 'job', 2, 1, 1, 'a', 'j', 'queued', 0, 0, 'x')",
      );
      sql.exec(
        "INSERT INTO ci_artifacts (id, run_id, attempt, job_id, name, size, status, created_at, updated_at, expires_at) VALUES (21, 1, 1, 11, 'a', 1, 'done', 0, 0, 0), (22, 2, 1, 12, 'b', 1, 'done', 0, 0, 0)",
      );
      const s = (args: Record<string, unknown>, at = now) =>
        dispatchScope(sql, args, at);

      expect(s({ $dispatch: "mine", $job: 11 })).toBeUndefined();
      expect(s({ $dispatch: "mine", $job: 12 })).toMatch(/job/);
      expect(s({ $dispatch: "mine", $run: 1 })).toBeUndefined();
      expect(s({ $dispatch: "mine", $run: 2 })).toMatch(/run/);
      expect(s({ $dispatch: "mine", $artifact: 21 })).toBeUndefined();
      expect(s({ $dispatch: "mine", $artifact: 22 })).toMatch(/artifact/);
      expect(s({ $dispatch: "mine", $job: "11 OR 1=1" })).toMatch(/job/);
      // Naming nothing is refused: a new route can't forget to say what it touches.
      expect(s({ $dispatch: "mine" })).toMatch(/names/);
      // Registering: its own runs; a re-run only of the run its dispatch was made for.
      expect(s({ $dispatch: "mine", $register: true })).toBeUndefined();
      expect(s({ $dispatch: "mine", $register: true, runId: 2 })).toMatch(
        /run/,
      );
      expect(
        s({ $dispatch: "rerun", $register: true, runId: 2 }),
      ).toBeUndefined();
      // An unknown dispatch (forged id, or swept after its keep time) and an ended one: nothing.
      expect(s({ $dispatch: "nope", $register: true })).toMatch(/known/);
      expect(s({ $dispatch: "done", $run: 3 })).toMatch(/ended/);
      expect(s({ $dispatch: "done", $run: 3 }, now - 1)).toBeUndefined();
      // Its last run completes: the grace for final uploads, then it ends.
      sql.exec(
        "UPDATE ci_runs SET status = 'completed', updated_at = ? WHERE id = 1",
        now,
      );
      expect(
        s({ $dispatch: "mine", $job: 11 }, now + SCOPE_GRACE_MS - 1),
      ).toBeUndefined();
      expect(
        s({ $dispatch: "mine", $job: 11 }, now + SCOPE_GRACE_MS + 1),
      ).toMatch(/ended/);
    });
  });
});

describe("a dispatch token's claims", () => {
  it("are read only from their own shape", () => {
    const good = { v: 1, repo: "ana/app", d: "d1", exp: 5 };
    expect(claimsOf(good)).toEqual(good);
    expect(claimsOf({ ...good, extra: true })).toEqual(good);
    for (const bad of [
      null,
      undefined,
      "claims",
      7,
      [good],
      { ...good, v: 2 },
      { ...good, d: "" },
      { ...good, repo: 1 },
      { ...good, exp: "5" },
      { ...good, exp: 1.5 },
      { v: 1, repo: "ana/app", d: "d1" },
    ])
      expect(claimsOf(bad)).toBeUndefined();
  });
});
