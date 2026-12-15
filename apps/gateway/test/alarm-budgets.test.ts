// The Durable Objects' alarms at their worst cases (charter: every invocation makes a small, fixed
// number of subrequests): each turn is counted by its own budget (src/counted.ts) and held to its
// class's ceiling (src/ceilings.ts), with the data that makes its largest step take a full page.
// Unit tests run with SUBREQUEST_BUDGET "enforce" (vitest.config.ts), so every other invocation
// any test makes is held to its ceiling too; test:api's audit holds the whole host's.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { lastInvocation } from "../src/budget";
import { CEILINGS } from "../src/ceilings";
import { accountStubByLogin, repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import type { Account } from "../src/accounts/account";
import { ARCHIVE_AFTER_MS, ARCHIVE_PAGE } from "../src/ci/retention";
import { RETIRE_PAGE } from "../src/accounts/retire";

const DAY = 86_400_000;

async function post(
  path: string,
  body: unknown,
  token = "test-admin",
): Promise<Record<string, unknown>> {
  const r = await SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${path}: ${text}`).toBeLessThan(300);
  return (text !== "" ? JSON.parse(text) : {}) as Record<string, unknown>;
}

/** Run one alarm turn in the instance; its subrequests. */
async function turn(inst: Repo | Account): Promise<number> {
  await inst.alarm();
  const b = lastInvocation(inst);
  expect(b?.label).toMatch(/\.alarm$/);
  return b?.used ?? -1;
}

describe("alarm turns at their worst cases", () => {
  it("Repo: a page of check runs' archive is a turn of its own, within the ceiling", async () => {
    const repo = "ab-org/archive";
    const stub = repoStub(env, repo);
    await stub.initRepo(
      {
        id: 99_001,
        owner: "ab-org",
        ownerType: "Organization",
        name: "archive",
        visibility: "private",
        protected: [],
        createdAt: Date.now(),
      },
      repo,
      [],
      SYSTEM,
    );
    const total = 2 * ARCHIVE_PAGE + 5;
    await runInDurableObject(stub, async (inst: Repo, state) => {
      await inst.ci("events", { repo, after: 0, limit: 1 });
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r99001')");
      const old = Date.now() - ARCHIVE_AFTER_MS - DAY;
      for (let i = 0; i < total; i++)
        sql.exec(
          "INSERT INTO ci_checks (kind, suite_id, head_sha, name, status, conclusion, steps, output, completed_at, created_at, updated_at, creator) VALUES ('job', 1, ?, 'build', 'completed', 'success', '[]', ?, ?, ?, ?, 'github-actions')",
          "b".repeat(40),
          JSON.stringify({ title: "Build", summary: "ok", text: `log ${i}` }),
          old,
          old,
          old,
        );
      const left = () =>
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM ci_checks WHERE archived_at IS NULL",
          )
          .one().n;
      const archiveDue = () =>
        sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'ci_archive'",
          )
          .toArray()[0]?.due ?? null;
      // The other turn only schedules the archive: nothing is archived in it.
      const first = await turn(inst);
      expect(first).toBeLessThanOrEqual(CEILINGS.Repo);
      expect(left()).toBe(total);
      expect(archiveDue()).not.toBeNull();
      const archiveTurns: number[] = [];
      while (left() > 0) {
        // The next page waits a second after the last; the test doesn't.
        sql.exec("UPDATE _retention SET due = 0 WHERE pass = 'ci_archive'");
        archiveTurns.push(await turn(inst));
        expect(archiveTurns.length).toBeLessThan(10);
      }
      // A page, then the main turn (owed after a solo turn, though the archive is due again), and
      // so on: a backlog never keeps the main turn waiting (program issues/do-alarm-isolation.md).
      expect(archiveTurns).toEqual([ARCHIVE_PAGE, 0, ARCHIVE_PAGE, 0, 5]);
      expect(Math.max(...archiveTurns)).toBeLessThanOrEqual(CEILINGS.Repo);
      // Its next page waits a second: the turn after a page is the other one.
      sql.exec(
        "UPDATE _retention SET due = ? WHERE pass = 'ci_archive'",
        Date.now() + 60_000,
      );
      expect(await turn(inst)).toBeLessThanOrEqual(CEILINGS.Repo);
    });
  });

  it("Account: a retirement moves its children up a page a turn, within the ceiling", async () => {
    const person = String(
      (await post("/api/users", { login: "ab-ret-p" })).token,
    );
    const aLogin = String(
      (await post("/api/v3/user/agents", { login: "ab-ret-a" }, person)).login,
    );
    expect(aLogin).toBe("ab-ret-p/ab-ret-a");
    const agent = String(
      (
        await post(
          `/api/principals/${encodeURIComponent(aLogin)}/token`,
          undefined,
        )
      ).token,
    );
    const children = 2 * RETIRE_PAGE + 3;
    for (let i = 0; i < children; i++)
      await post(
        "/api/v3/user/agents",
        {
          login: `ab-ret-c${i}`,
          grant: {
            permissions: { contents: "read", metadata: "read" },
            repositories: "all",
          },
        },
        agent,
      );
    await post(
      `/api/v3/users/${encodeURIComponent(aLogin)}/retire`,
      undefined,
      person,
    );
    await runInDurableObject(
      await constructed(accountStubByLogin(env, aLogin)),
      async (inst: Account, state) => {
        const phase = () =>
          state.storage.sql
            .exec<{ retire: string | null }>("SELECT retire FROM account")
            .one().retire;
        const turns: number[] = [];
        while (!String(phase()).includes('"done"')) {
          turns.push(await turn(inst));
          expect(turns.length).toBeLessThan(20);
        }
        expect(Math.max(...turns)).toBeLessThanOrEqual(CEILINGS.Account);
        // A full page of children moved in one turn: RETIRE_PAGE reparents and more.
        expect(Math.max(...turns)).toBeGreaterThan(RETIRE_PAGE);
        expect(
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM children")
            .one().n,
        ).toBe(0);
      },
    );
  });
});
