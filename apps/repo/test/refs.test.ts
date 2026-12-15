// The refs aspect: the atomic compare-and-swap a push runs, and the attributed log acceptance reads.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

type LogPage = Repo.Page<Repo.RefUpdate>;
type RefPage = Repo.Page<Refs.Val>;

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** A push's provenance, as the receive path records it. */
const pushBy = (
  accountId: number,
  ownerId: number | null,
  login: string | null = null,
): Refs.Write => ({
  act: actOf(accountId, ownerId, { login }),
  reason: "push",
  session: null,
  chain: ownerId === null ? [] : [ownerId],
});

async function fresh(
  name: string,
  visibility: Repo.Visibility = "private",
): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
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
      visibility,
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
        const by = pushBy(7, 11);
        expect(
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
            by,
            1,
            true,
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
          true,
        );
        expect(refused).toEqual([
          { name: "refs/heads/topic", ok: false, reason: "atomic push failed" },
          { name: "refs/heads/main", ok: false, reason: "stale info" },
        ]);
        expect(RefsSql.select(sql, "refs/heads/topic")).toBeUndefined();
        expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(A);
        // Not atomic: the passing command applies, the stale one is reported alone.
        expect(
          RefsSql.apply(
            sql,
            [
              { name: "refs/heads/topic", old: ZERO_OID, new: B },
              { name: "refs/heads/main", old: B, new: C },
            ],
            by,
            2,
            false,
          ),
        ).toEqual([
          { name: "refs/heads/topic", ok: true },
          { name: "refs/heads/main", ok: false, reason: "stale info" },
        ]);
        expect(RefsSql.select(sql, "refs/heads/topic")?.oid).toBe(B);
        expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(A);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: ZERO_OID }],
          { ...pushBy(11, null), act: Acts.nobody, reason: "bypass" },
          3,
          true,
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
          pushBy(7, 11),
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          pushBy(8, null),
          2,
          true,
        );
      },
    );
    const seal = (purpose: string) =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      });
    const ok = await stub.fetch("https://repo/log?after=0&limit=1", {
      headers: { authorization: "Bearer " + (await seal("acceptance")) },
    });
    expect(ok.status).toBe(200);
    const page = await ok.json<LogPage>();
    expect(page.items).toEqual([
      expect.objectContaining({
        ref: "refs/heads/main",
        new: A,
        by: { accountId: 7, ownerId: 11 },
        kind: "agent",
        reason: "push",
        chain: [11],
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
      expect.objectContaining({
        new: B,
        by: { accountId: 8, ownerId: null },
        kind: "user",
        chain: [],
      }),
    ]);
    expect(second.next).toBeNull();
    const wrong = await stub.fetch("https://repo/log", {
      headers: { authorization: "Bearer " + (await seal("transfer")) },
    });
    // Service claims from the right issuer for another purpose: lib's requireService, 403.
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ type: "service-refused" });
  });

  it("pages newest first before `before` for anyone who can read; a stranger to a private one finds nothing", async () => {
    const open = await fresh("refs-history", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(7, 11),
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          pushBy(7, 11),
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: B, new: C }],
          pushBy(7, 11),
          3,
          true,
        );
      },
    );
    const first = await open.fetch("https://repo/log?limit=2");
    expect(first.status).toBe(200);
    const newest = await first.json<LogPage>();
    expect(newest.items.map((u) => u.new)).toEqual([C, B]);
    const older = await (
      await open.fetch("https://repo/log?limit=2&before=" + String(newest.next))
    ).json<LogPage>();
    expect(older.items.map((u) => u.new)).toEqual([A]);
    expect(older.next).toBeNull();
    expect((await open.fetch("https://repo/log?limit=1001")).status).toBe(400);
    const closed = await fresh("refs-private");
    expect((await closed.fetch("https://repo/log")).status).toBe(404);
  });

  it("lists refs under a prefix by name, page by page, and counts branches and tags", async () => {
    const open = await fresh("refs-list", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/heads/topic", old: ZERO_OID, new: B },
            { name: "refs/heads/topic2", old: ZERO_OID, new: B },
            { name: "refs/tags/v1", old: ZERO_OID, new: C, peeled: A },
          ],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const first = await (
      await open.fetch("https://repo/refs?prefix=refs/heads/&limit=2")
    ).json<RefPage>();
    expect(first.items.map((r) => r.name)).toEqual([
      "refs/heads/main",
      "refs/heads/topic",
    ]);
    const second = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&after=" +
          String(first.next),
      )
    ).json<RefPage>();
    expect(second.items.map((r) => r.name)).toEqual(["refs/heads/topic2"]);
    expect(second.next).toBeNull();
    const tags = await (
      await open.fetch("https://repo/refs?prefix=refs/tags/")
    ).json<RefPage>();
    expect(tags.items).toEqual([{ name: "refs/tags/v1", oid: C, peeled: A }]);
    const counts = await (
      await open.fetch("https://repo/refs/counts")
    ).json<Refs.Counts>();
    expect(counts).toEqual({ branches: 3, tags: 1 });
    expect((await open.fetch("https://repo/refs/nope")).status).toBe(404);
  });
});
