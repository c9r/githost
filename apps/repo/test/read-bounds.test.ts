// Reads with a hard cap and a true total or a way on (plat-limits2's read-bounds audit): a commit's
// combined status past MAX_COMBINED contexts, and a subject's reactions page by page in the order
// they were left, through an index walk rather than a sort of them all.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as CiSql from "../src/ci/ci-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OID = "a".repeat(40);
const REPO = 4411;

async function fresh(name: string): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId: REPO,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return stub;
}

describe("read bounds", () => {
  it("answers a commit's combined status with at most MAX_COMBINED contexts and the true total", async () => {
    const stub = await fresh("bounds-status");
    const out = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const contexts = CiSql.MAX_COMBINED + 50;
        for (let i = 0; i < contexts; i++)
          CiSql.insertStatus(
            sql,
            REPO,
            {
              oid: OID,
              context: "ctx-" + String(i).padStart(4, "0"),
              // One failing context, last by name: it still comes first, and still decides the state.
              state: i === contexts - 1 ? "failure" : "success",
              description: null,
              targetUrl: null,
              creator: { accountId: 11, ownerId: null },
            },
            1,
          );
        return CiSql.combinedStatus(sql, REPO, OID);
      },
    );
    expect(out.statuses).toHaveLength(CiSql.MAX_COMBINED);
    expect(out.totalCount).toBe(CiSql.MAX_COMBINED + 50);
    expect(out.state).toBe("failure");
    expect(out.statuses[0]?.context).toBe("ctx-0149");
  });

  it("pages a subject's reactions oldest first, every one once, by an index walk", async () => {
    const stub = await fresh("bounds-reactions");
    const out = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const contents: Issues.Reaction[] = ["+1", "heart", "eyes"];
        // 25 reactions; several share a time, so the cursor must order past `at` alone.
        for (let i = 0; i < 25; i++)
          IssuesSql.insertReaction(sql, {
            subject: "issue",
            subjectId: 1,
            account: 100 + (i % 9),
            content: contents[Math.floor(i / 9)] ?? "+1",
            at: 1000 + Math.floor(i / 4),
          });
        const pages: string[][] = [];
        let cursor: Issues.ReactionCursor | undefined;
        for (;;) {
          const page = IssuesSql.selectReactions(sql, "issue", 1, 10, cursor);
          pages.push(page.items.map((r) => String(r.account) + r.content));
          if (page.next === null) break;
          const [at, account, content] = page.next.split(".");
          cursor = {
            at: Number(at),
            account: Number(account),
            content: content ?? "",
          };
        }
        const plan = sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT account_id, content, at FROM reactions WHERE subject_kind = ? " +
              "AND subject_id = ? AND (at, account_id, content) > (?, ?, ?) ORDER BY at, account_id, content LIMIT ?",
            "issue",
            1,
            -1,
            -1,
            "",
            11,
          )
          .toArray()
          .map((r) => r.detail)
          .join(" ");
        return { pages, plan };
      },
    );
    expect(out.pages.map((p) => p.length)).toEqual([10, 10, 5]);
    const all = out.pages.flat();
    expect(new Set(all).size).toBe(25);
    expect(out.plan).toMatch(/reactions_at/);
    expect(out.plan).not.toMatch(/TEMP B-TREE/);
  });
});
