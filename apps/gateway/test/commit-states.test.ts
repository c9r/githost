// actions/commit-states (ci/store.ts commitStates): each commit's latest check runs and statuses,
// rolled up in SQL. At the write caps (MAX_CHECKS_PER_SHA, MAX_STATUSES_PER_SHA) its counts hold.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_CHECKS_PER_SHA, MAX_STATUSES_PER_SHA } from "../src/ci/store";

const sha = (c: string) => c.repeat(40);

describe("commit states", () => {
  it("counts every latest check run and status of each commit, at the caps", async () => {
    const stub = await constructed(
      env.REPO.get(env.REPO.idFromName("commitstates/repo")),
    );
    // CI's tables, made by its first op.
    await stub.ci("commitStates", { repo: "commitstates/repo", shas: [] });
    await runInDurableObject(stub, (_o, state) => {
      const sql = state.storage.sql;
      const check = (
        s: string,
        name: string,
        status: string,
        conclusion: string | null,
      ) =>
        sql.exec(
          "INSERT INTO ci_checks (kind, suite_id, head_sha, name, status, conclusion, created_at, updated_at, creator) VALUES ('check', 1, ?, ?, ?, ?, 0, 0, 'x')",
          s,
          name,
          status,
          conclusion,
        );
      // a: MAX_CHECKS_PER_SHA check runs, 60% passing, 30% failing, 10% running.
      for (let i = 0; i < MAX_CHECKS_PER_SHA; i++) {
        if (i % 10 < 6) check(sha("a"), `c${i}`, "completed", "success");
        else if (i % 10 < 9) check(sha("a"), `c${i}`, "completed", "failure");
        else check(sha("a"), `c${i}`, "in_progress", null);
      }
      // b: MAX_STATUSES_PER_SHA statuses, one context each: half success, one error, the rest pending.
      for (let i = 0; i < MAX_STATUSES_PER_SHA; i++)
        sql.exec(
          "INSERT INTO ci_statuses (sha, context, state, creator, created_at) VALUES (?, ?, ?, 'x', 0)",
          sha("b"),
          `s${i}`,
          i < MAX_STATUSES_PER_SHA / 2
            ? "success"
            : i === MAX_STATUSES_PER_SHA - 1
              ? "error"
              : "pending",
        );
      // d: a check run that failed, then passed under the same name: only the latest counts.
      check(sha("d"), "build", "completed", "failure");
      check(sha("d"), "build", "completed", "success");
    });
    const r = await stub.ci("commitStates", {
      repo: "commitstates/repo",
      shas: [sha("a"), sha("b"), sha("c"), sha("d")],
    });
    // c has neither, so it's left out.
    expect(r).toEqual({
      states: {
        [sha("a")]: {
          state: "failure",
          total: MAX_CHECKS_PER_SHA,
          failing: (MAX_CHECKS_PER_SHA * 3) / 10,
          pending: MAX_CHECKS_PER_SHA / 10,
        },
        [sha("b")]: {
          state: "failure",
          total: MAX_STATUSES_PER_SHA,
          failing: 1,
          pending: MAX_STATUSES_PER_SHA / 2 - 1,
        },
        [sha("d")]: { state: "success", total: 1, failing: 0, pending: 0 },
      },
    });
  });
});
