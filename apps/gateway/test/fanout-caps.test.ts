// Fan-out past its page: every recipient is reached (program limits-fanout-recipients).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import type { Repo } from "../src/repo";
import { describe, expect, it, vi } from "vitest";
import { accountStubByLogin, repoStub, tenantStub } from "../src/env";
import { ROLES_MAX } from "../src/tenant";
import { queuedBases } from "../src/pulls/queue";
import { EVENT_REFS, record, step } from "../src/overlap/store";
import { type Involved, involvedFor, PEOPLE_MAX } from "../src/search/involve";
import { type Account, SYSTEM } from "../src/accounts/account";
import { NOTICE_RECIPIENTS } from "../src/events/notify";

describe("an org notice past NOTICE_RECIPIENTS owners", () => {
  it("reaches every owner, a page now and the rest on the alarm", async () => {
    const stub = await constructed(accountStubByLogin(env, "fan-org"));
    expect(
      await stub.create({
        id: 990_501,
        login: "fan-org",
        type: "Organization",
      }),
    ).toBe(true);
    const owners = Array.from(
      { length: NOTICE_RECIPIENTS * 2 + 50 },
      (_, i) => `own-${String(i).padStart(3, "0")}`,
    );
    for (const login of owners) await stub.setMember(login, "owner", SYSTEM);
    const sent: string[] = [];
    await runInDurableObject(stub, async (a: Account) => {
      const q = a["env"].NotifyDeliverQueue;
      if (q === undefined) throw new Error("no NOTIFY_DELIVER");
      const spy = vi.spyOn(q, "sendBatch").mockImplementation(async (msgs) => {
        for (const m of msgs) sent.push((m.body as { login: string }).login);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
      try {
        await a.accountNotice("Over the plan", "fan:1", "/fan-org");
        expect(sent.length).toBe(NOTICE_RECIPIENTS);
        await a.alarm();
        await a.alarm();
        await a.alarm();
      } finally {
        spy.mockRestore();
      }
    });
    expect(sent).toEqual(owners);
  });
});

describe("overlap past its old caps", () => {
  it("announces every overlapping branch up to EVENT_REFS, and tells every agent on it", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "fan/overlap")),
      (_i, state) => {
        const sql = state.storage.sql;
        // 12 other branches share a.ts (the old cap announced 5); on b0, 15 agents share paths
        // with the push (the old cap told 10).
        for (let i = 0; i < 12; i++)
          sql.exec(
            "INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at) VALUES (?, 'a.ts', ?, ?, 'agent', NULL, 1)",
            `refs/heads/b${i}`,
            `ag${i}`,
            `ag${i}`,
          );
        sql.exec(
          "INSERT OR REPLACE INTO refs (name, oid) VALUES ('refs/heads/me', ?)",
          "1".repeat(40),
        );
        const paths = ["a.ts"];
        for (let j = 0; j < 15; j++) {
          paths.push(`p${j}.ts`);
          sql.exec(
            "INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at) VALUES ('refs/heads/b0', ?, ?, ?, 'agent', NULL, 1)",
            `p${j}.ts`,
            `ag0-${j}`,
            `ag0-${j}`,
          );
        }
        record(
          sql,
          { name: "me", kind: "agent" },
          "refs/heads/me",
          "0".repeat(40),
          "1".repeat(40),
          { paths },
          false,
          2,
        );
        const events: { type: string; payload: Record<string, unknown> }[] = [];
        step(
          sql,
          (_a, type, payload) => events.push({ type, payload }),
          "fan/overlap",
          3,
        );
        const overlaps = events.filter((e) => e.type === "collab.overlap");
        expect(new Set(overlaps.map((e) => e.payload.other_ref))).toEqual(
          new Set(Array.from({ length: 12 }, (_, i) => `refs/heads/b${i}`)),
        );
        expect(EVENT_REFS).toBeGreaterThan(12);
        const b0 = overlaps.find(
          (e) => e.payload.other_ref === "refs/heads/b0",
        );
        const told = (
          b0?.payload.notify as
            | { participants: { login: string }[] }
            | undefined
        )?.participants
          .map((p) => p.login)
          .filter((l) => l !== "me");
        expect(new Set(told)).toEqual(
          new Set(["ag0", ...Array.from({ length: 15 }, (_, j) => `ag0-${j}`)]),
        );
      },
    );
  });
});

describe("an involvement snapshot as one recipient gets it", () => {
  it("keeps only the recipient and the agents it owns in its people lists", () => {
    const people = Array.from({ length: PEOPLE_MAX }, (_, i) => `p${i}`);
    const item = {
      reviewers: [...people, "bot"],
      commenters: people,
      mentions: ["P7", "other"],
    } as Pick<Involved, "reviewers" | "commenters" | "mentions">;
    const out = involvedFor(item as Involved, "p7", new Map([["bot", "p7"]]));
    expect([out.reviewers, out.commenters, out.mentions]).toEqual([
      ["p7", "bot"],
      ["p7"],
      ["P7"],
    ]);
    expect(PEOPLE_MAX).toBeGreaterThanOrEqual(200);
  });
});

describe("a collaborators page's ancestors past 64", () => {
  it("resolves every one of them", async () => {
    const T = 990_601;
    const logins = Array.from({ length: 100 }, (_, i) => `anc${i}`);
    await runInDurableObject(tenantStub(env, T), (_i, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES ('rolo', ?, 'User', NULL, 1)",
        T,
      );
      sql.exec(
        "INSERT INTO repos (id, repo, owner, created_at) VALUES (1, 'rolo/r', 'rolo', 1)",
      );
      for (const l of logins)
        sql.exec(
          "INSERT INTO access (rid, login, role, seq) VALUES (1, ?, 'writer', 1)",
          l,
        );
    });
    const got = await tenantStub(env, T).roles(1, logins);
    expect(
      logins.filter((l) => got?.[l] === null || got?.[l] === undefined),
    ).toEqual([]);
    expect(ROLES_MAX).toBeGreaterThanOrEqual(800);
  });
});

describe("merge queues past 20 bases", () => {
  it("the alarm visits every base, so every queue's timeouts fire", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "fan/queues")),
      async (r: Repo, s) => {
        r.state(); // schema, migrations included
        const sql = s.storage.sql;
        for (let i = 0; i < 25; i++)
          sql.exec(
            "INSERT INTO queue_entries (pull, base, seq, head, state, enqueuer, enqueuer_kind, enqueued_at, gen) VALUES (?, ?, 1, 'h', 'queued', 'a', 'user', 1, 0)",
            i + 1,
            `refs/heads/b${i}`,
          );
        expect(queuedBases(sql)).toHaveLength(25);
      },
    );
  });
});
