// The comparison of two role rules over every Tenant (src/role-compare/): it asks each account's
// Tenant page by page, says which never answered, and ends with one line that says it's done.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MISSES,
  PAGES,
  compareRoles,
  type Ask,
  type Progress,
} from "../../src/role-compare/role-compare.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { makeWorld } from "./replay.ts";

const none = { pairs: 4, roles: 0, reviews: 0, limits: 0, next: null };

async function progress(): Promise<Progress> {
  const row = await env.signin
    .prepare(
      "SELECT tenants, unanswered, pairs, roles, done_at AS doneAt FROM role_compare",
    )
    .first<Progress>();
  if (row === null) throw new Error("no progress");
  return row;
}

async function accounts(): Promise<number[]> {
  const all = await env.directory
    .prepare("SELECT id FROM accounts ORDER BY id")
    .all<{ id: number }>();
  return all.results.map((r) => r.id);
}

/** Runs until it's done, at most as often as it could need. */
async function finish(ask: Ask): Promise<number> {
  for (let runs = 1; runs < 500; runs++) {
    await compareRoles(env, 1_000 + runs, ask);
    if ((await progress()).doneAt !== null) return runs;
  }
  throw new Error("never done");
}

describe("comparing the role rules on every Tenant", () => {
  beforeEach(async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await env.signin
      .prepare(
        "UPDATE role_compare SET run = 0, account_id = 0, agent_id = 0, repo_id = 0, misses = 0, tenants = 0, unanswered = 0, pairs = 0, roles = 0, done_at = NULL",
      )
      .run();
    for (let i = 0; i < 7; i++)
      await env.directory
        .prepare(
          "INSERT INTO accounts (login, login_lc, type, created_at) VALUES (?1, ?1, 'User', 1)",
        )
        .bind("compared-" + crypto.randomUUID().slice(0, 8))
        .run();
  });

  it("asks every account once, in order, a few pages a run, then says it's done and stops asking", async () => {
    const ids = await accounts();
    const asked: number[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runs = await finish((id) => {
      asked.push(id);
      return Promise.resolve(none);
    });
    expect(asked).toEqual(ids);
    expect(runs).toBe(Math.ceil(ids.length / PAGES) + 1);
    expect(await progress()).toMatchObject({
      tenants: ids.length,
      unanswered: 0,
      pairs: 4 * ids.length,
      roles: 0,
    });
    expect(
      log.mock.calls.filter(([x]) => String(x).includes("done")),
    ).toHaveLength(1);
    log.mockRestore();
    asked.length = 0;
    await compareRoles(env, 9_000, (id) => {
      asked.push(id);
      return Promise.resolve(none);
    });
    expect(asked).toEqual([]);
  });

  it("goes on inside a Tenant with more than a page, and adds up what differs", async () => {
    const [first = 0] = await accounts();
    const from: unknown[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await finish((id, at) => {
      if (id !== first) return Promise.resolve(none);
      from.push(at);
      return Promise.resolve(
        from.length < 5
          ? { ...none, roles: 1, next: { agentId: 9, repoId: from.length } }
          : none,
      );
    });
    expect(from).toEqual([
      { agentId: 0, repoId: 0 },
      ...[1, 2, 3, 4].map((repoId) => ({ agentId: 9, repoId })),
    ]);
    expect((await progress()).roles).toBe(4);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it("asks a Tenant that doesn't answer again, then counts it as unanswered and goes on", async () => {
    const ids = await accounts();
    const down = ids[2] ?? 0;
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let tries = 0;
    await finish((id) => {
      if (id !== down) return Promise.resolve(none);
      tries++;
      return Promise.reject(new Error("down"));
    });
    expect(tries).toBe(MISSES);
    expect(error).toHaveBeenCalledTimes(1);
    expect(await progress()).toMatchObject({
      tenants: ids.length - 1,
      unanswered: 1,
    });
    error.mockRestore();
  });
});
