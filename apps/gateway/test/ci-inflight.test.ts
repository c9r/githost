// At most CI_MAX_INFLIGHT_DISPATCHES dispatches of one repository are in flight at once (hardening.md
// H5); the rest wait, pending, for the Repo DO's alarm, as GitHub queues runs past its limits.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  CiStore,
  type Dispatch,
  MAX_INFLIGHT_DISPATCHES,
  maxInFlight,
} from "../src/ci/store";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

const base: Omit<Dispatch, "dispatchId"> = {
  repo: "acceptance/inflight",
  event: "push",
  sha: "a".repeat(40),
  ref: "refs/heads/main",
  actor: "ana",
};

describe("dispatches in flight per repository", () => {
  it("the limit: 20 unless set; 0 is no limit; nonsense is the default", () => {
    expect(maxInFlight({})).toBe(MAX_INFLIGHT_DISPATCHES);
    expect(MAX_INFLIGHT_DISPATCHES).toBe(20);
    expect(maxInFlight({ CI_MAX_INFLIGHT_DISPATCHES: "3" })).toBe(3);
    expect(maxInFlight({ CI_MAX_INFLIGHT_DISPATCHES: "0" })).toBe(0);
    expect(maxInFlight({ CI_MAX_INFLIGHT_DISPATCHES: "-1" })).toBe(20);
    expect(maxInFlight({ CI_MAX_INFLIGHT_DISPATCHES: "x" })).toBe(20);
  });

  it("past the limit a new dispatch is held and the alarm sends none; as runs complete, it sends again", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/inflight")),
      async (_: Repo, state) => {
        const s = new CiStore(
          state.storage,
          { ...env, CI_MAX_INFLIGHT_DISPATCHES: "2" },
          "acceptance/inflight",
        );
        const sql = state.storage.sql;
        const now = Date.now();
        const run = (d: string, status: string) =>
          sql.exec(
            `INSERT INTO ci_runs (workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor, status, suite_id, created_at, updated_at, run_started_at, last_seen)
           VALUES (1, 1, 1, ?, '{}', 'push', 'a', 'refs/heads/main', 'x', 'x', ?, 1, 0, 0, 0, 0)`,
            d,
            status,
          );
        // Two taken: one running, one taken a moment ago with no run registered yet.
        const a = s.newDispatch(base);
        const b = s.newDispatch(base);
        expect([a.held, b.held]).toEqual([undefined, undefined]);
        s.dispatchSent(a.dispatchId, now);
        s.dispatchSent(b.dispatchId, now);
        run(a.dispatchId, "in_progress");
        expect(s.inFlight(now)).toBe(2);

        // A third is held: its maker doesn't send it, and neither does the alarm.
        const c = s.newDispatch(base);
        expect(c.held).toMatch(
          /waiting: this repository already has 2 dispatches in progress/,
        );
        const stored = sql
          .exec<{ body: string }>(
            "SELECT body FROM ci_dispatches WHERE id = ?",
            c.dispatchId,
          )
          .one().body;
        expect((JSON.parse(stored) as { held?: unknown }).held).toBeUndefined();
        sql.exec(
          "UPDATE ci_dispatches SET next_at = 0 WHERE id = ?",
          c.dispatchId,
        );
        const sent: string[] = [];
        const send = async (d: Dispatch) => (
          sent.push(d.dispatchId),
          undefined
        );
        await s.retryDispatches(send, now);
        expect(sent).toEqual([]);
        const row = sql
          .exec<{ state: string; error: string; tries: number }>(
            "SELECT state, error, tries FROM ci_dispatches WHERE id = ?",
            c.dispatchId,
          )
          .one();
        expect(row).toMatchObject({ state: "pending", tries: 0 });
        expect(row.error).toMatch(/^waiting:/);

        // b's runner registered nothing (no workflow matched): it stops counting after 10 minutes.
        // a's run completes. Room for c, which the alarm sends.
        sql.exec(
          "UPDATE ci_runs SET status = 'completed' WHERE dispatch_id = ?",
          a.dispatchId,
        );
        expect(s.inFlight(now)).toBe(1);
        expect(s.inFlight(now + 10 * 60_000 + 1)).toBe(0);
        sql.exec(
          "UPDATE ci_dispatches SET next_at = 0 WHERE id = ?",
          c.dispatchId,
        );
        await s.retryDispatches(send, now + 1000);
        expect(sent).toEqual([c.dispatchId]);
        expect(
          sql
            .exec<{ state: string }>(
              "SELECT state FROM ci_dispatches WHERE id = ?",
              c.dispatchId,
            )
            .one().state,
        ).toBe("sent");
      },
    );
  });

  it("with no limit (0), nothing is held", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/inflight-none")),
      async (_: Repo, state) => {
        const s = new CiStore(
          state.storage,
          { ...env, CI_MAX_INFLIGHT_DISPATCHES: "0" },
          "acceptance/inflight-none",
        );
        for (let i = 0; i < 5; i++) {
          const d = s.newDispatch({
            ...base,
            repo: "acceptance/inflight-none",
          });
          expect(d.held).toBeUndefined();
          s.dispatchSent(d.dispatchId);
        }
      },
    );
  });
});
