// The refs aspect: the atomic compare-and-swap a push runs, and the attributed log acceptance reads.
import { env, runInDurableObject } from "cloudflare:test";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

type LogPage = Repo.Page<Repo.RefUpdate>;

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

async function fresh(name: string): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", for: null },
    aud: [name],
  });
  const response = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId: 1,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "private",
    }),
  });
  expect(response.status).toBe(201);
  return stub;
}

describe("refs", () => {
  it("moves every ref or none: one stale old refuses the whole push", async () => {
    const stub = await fresh("refs-cas");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = { accountId: 7, ownerId: 11 };
        expect(
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
            by,
            1,
          ),
        ).toEqual([{ name: "refs/heads/main", ok: true }]);
        const refused = RefsSql.apply(
          sql,
          [
            { name: "refs/heads/topic", old: ZERO_OID, new: B },
            { name: "refs/heads/main", old: B, new: C },
          ],
          by,
          2,
        );
        expect(refused).toEqual([
          { name: "refs/heads/topic", ok: false, reason: "atomic push failed" },
          { name: "refs/heads/main", ok: false, reason: "stale info" },
        ]);
        expect(RefsSql.select(sql, "refs/heads/topic")).toBeUndefined();
        expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(A);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: ZERO_OID }],
          null,
          3,
        );
        expect(RefsSql.select(sql, "refs/heads/main")).toBeUndefined();
      },
    );
  });

  it("logs every update in order with its agent, for api's acceptance seal only", async () => {
    const stub = await fresh("refs-log");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          { accountId: 7, ownerId: 11 },
          1,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          { accountId: 8, ownerId: null },
          2,
        );
      },
    );
    const seal = (purpose: string) =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, for: null },
        aud: ["refs-log"],
      });
    const ok = await stub.fetch("https://repo/log?limit=1", {
      headers: { authorization: "Bearer " + (await seal("acceptance")) },
    });
    expect(ok.status).toBe(200);
    const page = await ok.json<LogPage>();
    expect(page.items).toEqual([
      expect.objectContaining({
        ref: "refs/heads/main",
        new: A,
        by: { accountId: 7, ownerId: 11 },
      }),
    ]);
    const rest = await stub.fetch(
      "https://repo/log?after=" + String(page.next),
      {
        headers: { authorization: "Bearer " + (await seal("acceptance")) },
      },
    );
    const second = await rest.json<LogPage>();
    expect(second.items).toEqual([
      expect.objectContaining({ new: B, by: { accountId: 8, ownerId: null } }),
    ]);
    expect(second.next).toBeNull();
    const wrong = await stub.fetch("https://repo/log", {
      headers: { authorization: "Bearer " + (await seal("transfer")) },
    });
    expect(wrong.status).toBe(401);
  });
});
