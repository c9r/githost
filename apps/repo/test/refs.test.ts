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
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { MIGRATED } from "../src/protection/protection.ts";
import * as Rules from "./fixtures/rules.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import { keptName, ZERO_OID } from "../src/refs/refs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { HooksService } from "@githost/hooks/client";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import { engineHooks, type EngineCall } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { placeRepo } from "./directory.ts";

type LogPage = Repo.Page<Repo.RefUpdate>;
type RefPage = Repo.Page<Refs.Val>;
type KeptPage = Repo.Page<Refs.KeptVal>;

/** The owner (11) signed in: admin of every repository `fresh` makes, with no Tenant call. */
async function owner(): Promise<Record<string, string>> {
  return await signedIn(11);
}

/**
 * Owner 11's Tenant holds repository `repoId` (named `name`), and person `writer` has the write role
 * there, invited and accepted: someone who can see and push to it, but doesn't administer it.
 */
async function withWriter(
  repoId: number,
  name: string,
  writer: number,
): Promise<void> {
  const owner = 11;
  const by = async (
    iss: "auth" | "repo",
    purpose: string,
  ): Promise<Record<string, string>> => ({
    authorization:
      "Bearer " +
      (await testSeal({
        iss,
        key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      })),
  });
  const tenant = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<unknown> => {
    const res = await env.TenantDomain.getByName("t" + String(owner)).fetch(
      "https://tenant.local" + path,
      {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      },
    );
    const text = await res.text();
    if (res.status >= 300) throw new Error(path + ": " + text);
    return text === "" ? null : JSON.parse(text);
  };
  await tenant("POST", "/", await by("auth", "construct"), {
    tenantId: owner,
    kind: "User",
    firstOwner: null,
  });
  await placeRepo(env.directory, repoId, owner);
  await tenant(
    "POST",
    "/replication/deliver",
    await by("repo", "replication"),
    {
      stream: { kind: "repo", id: repoId },
      events: [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name,
          ownerId: owner,
          visibility: "public",
        },
      ],
    },
  );
  const invited = await tenant(
    "POST",
    "/reach/invitations",
    await signedIn(owner),
    { kind: "repo", repoId, inviteeId: writer, role: "write" },
  );
  await tenant(
    "POST",
    "/reach/invitations/" +
      String(Reflect.get(Object(invited), "inviteId")) +
      "/accept",
    await signedIn(writer),
    null,
  );
}

/** Headers for person `id`, signed in: 11 owns the test repositories, anyone else is a stranger. */
async function signedIn(id: number): Promise<Record<string, string>> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });
  return {
    authorization: "Bearer " + seal,
    "content-type": "application/json",
  };
}

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);

/** A push's provenance, as the receive path records it. */
const pushBy = (
  accountId: number,
  ownerId: number | null,
  login: string | null = null,
): Refs.Write => ({
  act: actOf(accountId, ownerId, { login }),
  reason: "push",
  session: null,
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

  it("reads a page of refs from where the last ended, not from the prefix again", async () => {
    const stub = await fresh("refs-page-cost");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const name = (i: number): string =>
          "refs/heads/b" + String(i).padStart(3, "0");
        RefsSql.apply(
          sql,
          [
            "refs/tags/v1",
            ...Array.from({ length: 300 }, (_, i) => name(i)),
          ].map((ref) => ({ name: ref, old: ZERO_OID, new: A })),
          pushBy(7, 11),
          1,
          true,
        );
        const cursors: { readonly rowsRead: number }[] = [];
        const counting = new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== "exec")
              return Reflect.get(target, key, receiver) as unknown;
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          },
        });
        const page = (prefix: string, after: string): string[] =>
          RefsSql.selectMany(counting, { prefix, after, limit: 25 }).map(
            (r) => r.name,
          );
        const from = (i: number): string[] =>
          Array.from({ length: 25 }, (_, k) => name(i + k));
        expect(page("refs/heads/", "")).toEqual(from(0));
        expect(page("refs/heads/", name(249))).toEqual(from(250));
        // An `after` before the prefix starts at the prefix; past it, nothing is left.
        expect(page("refs/heads/", "refs/a")).toEqual(from(0));
        expect(page("refs/heads/", "refs/tags/v0")).toEqual([]);
        const down = (after: string): string[] =>
          RefsSql.selectMany(counting, {
            prefix: "refs/heads/",
            after,
            descending: true,
            limit: 25,
          }).map((r) => r.name);
        expect(down("")).toEqual(from(275).toReversed());
        expect(down(name(50))).toEqual(from(25).toReversed());
        // Past the prefix, it starts at the prefix's last name, never at a tag.
        expect(down("refs/tags/v2")).toEqual(from(275).toReversed());
        for (const c of cursors) expect(c.rowsRead).toBeLessThanOrEqual(27);
      },
    );
  });

  it("streams the whole log as the acceptance interface's array, past a page, naming agents as their seals did", async () => {
    const stub = await fresh("refs-log-stream");
    const updates = 2_345;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        let old = ZERO_OID;
        for (let i = 0; i < updates; i++) {
          const next = (i + 1).toString(16).padStart(40, "0");
          // An acceptance agent (owned by the org, id 1), a person, and no one, in turn.
          const write: Refs.Write =
            i % 3 === 0
              ? pushBy(1_100_000_000_000, 1, "acceptance/writer")
              : i % 3 === 1
                ? pushBy(11, null, "u11")
                : { ...pushBy(11, null), act: Acts.nobody };
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old, new: next }],
            write,
            i + 1,
            true,
          );
          old = next;
        }
      },
    );
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    expect(res.status).toBe(200);
    const log = await res.json<Refs.AcceptanceLogEntry[]>();
    expect(log).toHaveLength(updates);
    expect(log[0]).toEqual({
      agent: "writer",
      ref: "refs/heads/main",
      old: ZERO_OID,
      new: "1".padStart(40, "0"),
    });
    expect(log[1]?.agent).toBe("u11");
    expect(log[2]?.agent).toBe("");
    expect(log.at(-1)?.new).toBe(updates.toString(16).padStart(40, "0"));
    for (let i = 1; i < log.length; i++)
      expect(log[i]?.old).toBe(log[i - 1]?.new);

    // Only the acceptance interface reads it so.
    const person = await stub.fetch("https://repo/log?format=acceptance", {
      headers: await owner(),
    });
    expect(person.status).toBe(403);
  });

  it("names the acceptance holder's agents bare, as the org's", async () => {
    const stub = await fresh("refs-log-holder");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(1_100_000_000_001, 2, "acceptance-agents/w"),
          1,
          true,
        );
      },
    );
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    const log = await res.json<Refs.AcceptanceLogEntry[]>();
    expect(log.map((e) => e.agent)).toEqual(["w"]);
  });

  it("streams an empty log as an empty array", async () => {
    const stub = await fresh("refs-log-empty");
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("[]");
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
          [{ name: "refs/heads/main", old: A, new: B, forced: false }],
          pushBy(7, 11),
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: B, new: C, forced: false }],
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
    // Descending, as GitHub's tags list: the page's lowest name continues it.
    const down = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&order=desc",
      )
    ).json<RefPage>();
    expect(down.items.map((r) => r.name)).toEqual([
      "refs/heads/topic2",
      "refs/heads/topic",
    ]);
    const rest = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&order=desc&after=" +
          String(down.next),
      )
    ).json<RefPage>();
    expect(rest.items.map((r) => r.name)).toEqual(["refs/heads/main"]);
    expect(rest.next).toBeNull();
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

  it("says which branches and tags a path starts with, whole segments only", async () => {
    const open = await fresh("refs-leads", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/docs/folding", old: ZERO_OID, new: A },
            { name: "refs/heads/docs/fold", old: ZERO_OID, new: B },
            { name: "refs/tags/docs", old: ZERO_OID, new: C },
          ],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const leads = async (path: string): Promise<string[]> =>
      (
        await (
          await open.fetch(
            "https://repo/refs?leads=" + encodeURIComponent(path),
          )
        ).json<RefPage>()
      ).items.map((r) => r.name);
    expect(await leads("docs/folding/src/a.ts")).toEqual([
      "refs/heads/docs/folding",
      "refs/tags/docs",
    ]);
    expect(await leads("refs/heads/docs/fold/a.ts")).toEqual([
      "refs/heads/docs/fold",
    ]);
    expect(await leads("main/a.ts")).toEqual([]);
    // Longer than any ref may be: no more names than that are looked for.
    expect(await leads("docs/" + "x/".repeat(4000))).toEqual([
      "refs/tags/docs",
    ]);
  });

  it("keeps what a deletion or a force push replaced, never a fast-forward or the queue's refs, and arms one expiry", async () => {
    const stub = await fresh("refs-kept", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/tags/v1", old: ZERO_OID, new: C, peeled: A },
            {
              name: "refs/heads/gh-readonly-queue/main/pr-1",
              old: ZERO_OID,
              new: A,
            },
          ],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B, forced: false }],
          by,
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: B, new: C }],
          by,
          3,
          true,
        );
        RefsSql.apply(
          sql,
          [
            { name: "refs/tags/v1", old: C, new: ZERO_OID },
            {
              name: "refs/heads/gh-readonly-queue/main/pr-1",
              old: A,
              new: ZERO_OID,
            },
          ],
          by,
          4,
          true,
        );
        const kept = sql
          .exec<{ ref: string; oid: string; peeled: string | null }>(
            "SELECT ref, oid, peeled FROM kept_tips ORDER BY seq",
          )
          .toArray();
        expect(kept).toEqual([
          { ref: "refs/heads/main", oid: B, peeled: null },
          { ref: "refs/tags/v1", oid: C, peeled: A },
        ]);
        const queued = sql
          .exec<{ n: number; scheduled: number }>(
            "SELECT COUNT(*) AS n, MIN(scheduled) AS scheduled FROM actor_queue WHERE type = 'refs/expire-kept'",
          )
          .one();
        expect(queued).toEqual({ n: 1, scheduled: 3 + RESTORE_WINDOW_MS });
      },
    );
    // What was taken back is listed only for who can write, on a public repository too.
    expect((await stub.fetch("https://repo/refs/kept")).status).toBe(401);
    expect((await stub.fetch("https://repo/refs/kept?deleted=1")).status).toBe(
      401,
    );
    const headers = await owner();
    const all = await (
      await stub.fetch("https://repo/refs/kept", { headers })
    ).json<KeptPage>();
    expect(all.items.map((k) => [k.ref, k.oid, k.reason])).toEqual([
      ["refs/tags/v1", C, "deletion"],
      ["refs/heads/main", B, "force_push"],
    ]);
    expect(all.items[0]?.expiresAt).toBe(4 + RESTORE_WINDOW_MS);
    const main = await (
      await stub.fetch("https://repo/refs/kept?ref=refs/heads/main", {
        headers,
      })
    ).json<KeptPage>();
    expect(main.items.map((k) => k.oid)).toEqual([B]);
    const deleted = await (
      await stub.fetch("https://repo/refs/kept?deleted=1", { headers })
    ).json<KeptPage>();
    expect(deleted.items.map((k) => k.ref)).toEqual(["refs/tags/v1"]);
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/main", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items.map((u) => [u.new, u.kept])).toEqual([
      [C, true],
      [B, false],
      [A, false],
    ]);
  });

  it("leaves what was taken back out of the log for who can't write, removed or not, and nothing that's still shown", async () => {
    const stub = await fresh("refs-log-withheld", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const move = (
          name: string,
          old: string,
          to: string,
          at: number,
          forced: boolean,
        ): void => {
          RefsSql.apply(sql, [{ name, old, new: to, forced }], by, at, true);
        };
        // A secret pushed (B), built on (C), then both forced away: A stays shown, as v's target.
        move("refs/heads/main", ZERO_OID, A, 1, false);
        move("refs/heads/main", A, B, 2, false);
        move("refs/heads/main", B, C, 3, false);
        move("refs/heads/main", C, D, 4, true);
        move("refs/heads/v", ZERO_OID, A, 5, false);
        move("refs/heads/gone", ZERO_OID, E, 6, false);
        move("refs/heads/gone", E, ZERO_OID, 7, true);
      },
    );
    const headers = await owner();
    const log = async (
      init: RequestInit,
    ): Promise<readonly (readonly [string | null, string | null, boolean])[]> =>
      (
        await (
          await stub.fetch("https://repo/log?after=0", init)
        ).json<LogPage>()
      ).items.map((u) => [u.old, u.new, u.kept]);
    const whole = [
      [ZERO_OID, A, false],
      [A, B, false],
      [B, C, false],
      [C, D, true],
      [ZERO_OID, A, false],
      [ZERO_OID, E, false],
      [E, ZERO_OID, true],
    ];
    const without = [
      [ZERO_OID, A, false],
      [A, null, false],
      [null, null, false],
      [null, D, false],
      [ZERO_OID, A, false],
      [ZERO_OID, null, false],
      [null, ZERO_OID, false],
    ];
    expect(await log({ headers })).toEqual(whole);
    expect(await log({})).toEqual(without);
    // Removed for good: still left out, though nothing is kept to tell by.
    await stub.fetch("https://repo/refs/kept", { method: "DELETE", headers });
    await runInDurableObject(stub, (instance: RepoDomain) => instance.alarm());
    expect(await log({})).toEqual(without);
    expect(await log({ headers })).toEqual(
      whole.map(([old, to]) => [old, to, false]),
    );
  });

  it("removes a kept tip for good, named whole, or every one, by the repository's administrator, a root until what only it reached is listed", async () => {
    const stub = await fresh("refs-kept-remove", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const main = "refs/heads/main";
        const move = (old: string, to: string, at: number): void => {
          RefsSql.apply(sql, [{ name: main, old, new: to }], by, at, true);
        };
        move(ZERO_OID, A, 1);
        move(A, B, 2);
        move(B, C, 3);
        move(C, D, 4);
      },
    );
    const headers = await owner();
    const list = async (): Promise<readonly Refs.KeptVal[]> =>
      (
        await (
          await stub.fetch("https://repo/refs/kept", { headers })
        ).json<KeptPage>()
      ).items;
    const remove = (
      path: string,
      by: Record<string, string> = headers,
    ): Promise<Response> =>
      stub.fetch("https://repo/refs/kept" + path, {
        method: "DELETE",
        headers: by,
      });
    const reclaim = (): Promise<{ due: number | undefined; kept: string[] }> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => ({
          due: PacksSql.selectWork(state.storage.sql, "reclaim"),
          kept: state.storage.sql
            .exec<{ oid: string }>("SELECT oid FROM kept_tips ORDER BY seq")
            .toArray()
            .map((k) => k.oid),
        }),
      );
    const [ofC, ofB, ofA] = await list();
    if (ofA === undefined || ofB === undefined || ofC === undefined)
      throw new Error("three kept tips");
    expect([ofA.oid, ofB.oid, ofC.oid]).toEqual([A, B, C]);
    const named = (k: Refs.KeptVal): string =>
      `/${String(k.seq)}?name=${encodeURIComponent(keptName(k))}`;

    expect((await remove(named(ofB), {})).status).toBe(401);
    expect((await remove("", {})).status).toBe(401);
    // Someone who can't write here isn't told kept tips exist (404); a writer who doesn't administer
    // the repository is refused (403). Nothing is removed either way (the list is checked below).
    const stranger = await signedIn(12);
    expect((await remove(named(ofB), stranger)).status).toBe(404);
    expect((await remove("", stranger)).status).toBe(404);
    await withWriter(1, "refs-kept-remove", 13);
    const writer = await signedIn(13);
    expect((await remove(named(ofB), writer)).status).toBe(403);
    expect((await remove("", writer)).status).toBe(403);
    // Another tip's name on this seq: nothing is removed on a mix-up.
    expect(
      (
        await remove(
          `/${String(ofB.seq)}?name=${encodeURIComponent(keptName(ofA))}`,
        )
      ).status,
    ).toBe(404);
    expect((await remove("/999")).status).toBe(404);
    expect((await reclaim()).kept).toEqual([A, B, C]);

    const asked = Date.now();
    const gone = await remove(named(ofB));
    expect([gone.status, await gone.json()]).toEqual([202, { removed: 1 }]);
    const after = await reclaim();
    expect(after.kept).toEqual([A, C]);
    expect(after.due).toBeGreaterThanOrEqual(asked);
    expect(after.due).toBeLessThanOrEqual(Date.now());
    expect((await list()).map((k) => k.oid)).toEqual([C, A]);
    expect((await remove(named(ofB))).status, "gone already").toBe(404);
    const back = await stub.fetch(
      `https://repo/refs/kept/${String(ofB.seq)}/restore`,
      { method: "POST", headers, body: "{}" },
    );
    expect(back.status, "and not restored").toBe(404);

    const all = await remove("");
    expect([all.status, await all.json()]).toEqual([202, { removed: 2 }]);
    await runInDurableObject(stub, (instance: RepoDomain) => instance.alarm());
    expect((await reclaim()).kept).toEqual([]);
    expect((await remove("")).status, "nothing left to take").toBe(202);

    // Who did it, when and to which ref stays, for who can write; what the tips were doesn't.
    const removed = "https://repo/refs/kept/removed";
    expect((await stub.fetch(removed)).status).toBe(401);
    const trail = await (await stub.fetch(removed, { headers })).text();
    const { items } = JSON.parse(trail) as Repo.Page<Refs.KeptRemoval>;
    const by = { accountId: 11, ownerId: null };
    expect(items).toEqual([
      { id: 2, ref: null, replacedAt: null, removed: 2, by, at: items[0]?.at },
      {
        id: 1,
        ref: "refs/heads/main",
        replacedAt: ofB.at,
        removed: 1,
        by,
        at: items[1]?.at,
      },
    ]);
    expect(items[1]?.at).toBeGreaterThanOrEqual(asked);
    for (const oid of [A, B, C]) expect(trail).not.toContain(oid);
  });

  it("takes every kept tip when asked for all, more than a pass's page", async () => {
    const stub = await fresh("refs-kept-remove-many", "public");
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const { sql } = context;
      const at = Date.now() - 1000;
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1201) " +
          "INSERT INTO kept_tips (seq, ref, oid, peeled, at) SELECT i, 'refs/heads/b' || i, ?, NULL, ? FROM n",
        A,
        at,
      );
      const left = (): number =>
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
      expect(RefsSql.askExpireKept(sql, Date.now(), null, Date.now())).toBe(
        1201,
      );
      const passes: number[] = [];
      for (let i = 0; i < 4 && left() > 0; i++) {
        passes.push(RefsSql.expireKept(sql, Date.now()).expired);
      }
      expect([left(), passes]).toEqual([0, [500, 500, 201]]);
    });
  });

  it("forgets kept tips past the window, a page at a time, and disarms when none are left", async () => {
    const stub = await fresh("refs-kept-expiry");
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const now = Date.now();
        const old = now - RESTORE_WINDOW_MS - 1;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/a", old: ZERO_OID, new: A }],
          by,
          old,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/a", old: A, new: ZERO_OID }],
          by,
          old,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/b", old: ZERO_OID, new: B }],
          by,
          now,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/b", old: B, new: ZERO_OID }],
          by,
          now,
          true,
        );
        sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
        await instance.alarm();
        expect(
          sql.exec<{ ref: string }>("SELECT ref FROM kept_tips").toArray(),
        ).toEqual([{ ref: "refs/heads/b" }]);
        const next = sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'refs/expire-kept'",
          )
          .toArray();
        expect(next).toEqual([{ scheduled: now + RESTORE_WINDOW_MS }]);
        // Run twice, as at-least-once may: the same end. Time moves for the mark as for the
        // message: one the mark isn't due for is a stale repeat, and does nothing.
        sql.exec("UPDATE kept_tips SET at = ?", old);
        sql.exec("UPDATE kept_expiry SET due = 0");
        sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
        await instance.alarm();
        expect(sql.exec("SELECT 1 FROM kept_tips").toArray()).toEqual([]);
        expect(sql.exec("SELECT 1 FROM kept_expiry").toArray()).toEqual([]);
        expect(
          sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'refs/expire-kept'")
            .toArray(),
        ).toEqual([]);
      },
    );
  });

  it("restores a kept tip as a push of it would: to its ref, or a new one, keeping what it replaces", async () => {
    const stub = await fresh("refs-restore", "public");
    const engineCalls: EngineCall[] = [];
    await runInDurableObject(
      stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        // The default branch's restore is judged by the push hooks: the engine reads its changes.
        instance.ports = {
          ...instance.portsOf(),
          engine: engineHooks(engineCalls),
        };
        // Construction built the context with the Worker's ports: the next call builds it anew.
        instance.context = undefined;
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: ZERO_OID, new: B }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: B, new: ZERO_OID }],
          by,
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: C }],
          by,
          3,
          true,
        );
      },
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept", { headers: await owner() })
    ).json<KeptPage>();
    const [force, deletion] = kept.items;
    expect(force?.reason).toBe("force_push");
    expect(deletion?.reason).toBe("deletion");
    const restore = async (
      seq: number | undefined,
      body: unknown,
      headers: Record<string, string>,
    ): Promise<Response> =>
      stub.fetch(`https://repo/refs/kept/${String(seq)}/restore`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    // Anonymous readers never restore.
    expect((await restore(deletion?.seq, {}, {})).status).toBe(401);
    const back = await restore(deletion?.seq, {}, await owner());
    expect(back.status).toBe(200);
    expect(await back.json()).toEqual({ ref: "refs/heads/topic", oid: B });
    // To a ref that exists (not its own): refused, nothing moved.
    const taken = await restore(
      force?.seq,
      { ref: "refs/heads/topic" },
      await owner(),
    );
    expect(taken.status).toBe(422);
    const copy = await restore(
      force?.seq,
      { ref: "refs/heads/rescued" },
      await owner(),
    );
    expect(await copy.json()).toEqual({ ref: "refs/heads/rescued", oid: A });
    expect(
      (await restore(force?.seq, { ref: "refs/heads/a..b" }, await owner()))
        .status,
    ).toBe(422);
    expect((await restore(999, {}, await owner())).status).toBe(404);
    // Over its own ref: a force, so C is kept in turn and the restore is undone the same way.
    const undo = await restore(force?.seq, {}, await owner());
    expect(await undo.json()).toEqual({ ref: "refs/heads/main", oid: A });
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/main&limit=1", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items[0]).toMatchObject({
      old: C,
      new: A,
      reason: "restore",
      by: { accountId: 11, ownerId: null },
      kind: "user",
      kept: true,
    });
    const again = await (
      await stub.fetch("https://repo/refs/kept?ref=refs/heads/main&limit=1", {
        headers: await owner(),
      })
    ).json<KeptPage>();
    expect(again.items[0]).toMatchObject({ oid: C, reason: "restore" });
    // Each restore is a push of the tip as far as the feed, webhooks and CI are concerned.
    const pushed = await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string; actorId: number | null }>(
            "SELECT payload, actor_id AS actorId FROM repo_events WHERE type = 'refs.pushed' ORDER BY seq",
          )
          .toArray()
          .map((e) => ({
            actorId: e.actorId,
            ...(JSON.parse(e.payload) as object),
          })),
    );
    expect(pushed).toMatchObject([
      {
        actorId: 11,
        ref: "refs/heads/topic",
        old: ZERO_OID,
        new: B,
        forced: false,
        reason: "restore",
        restored: deletion?.seq,
      },
      {
        actorId: 11,
        ref: "refs/heads/rescued",
        old: ZERO_OID,
        new: A,
        forced: false,
        reason: "restore",
      },
      {
        actorId: 11,
        ref: "refs/heads/main",
        old: C,
        new: A,
        forced: true,
        reason: "restore",
        restored: force?.seq,
      },
    ]);
  });

  it("deletes a ref as a push of its deletion would: kept, attributed, refused on the default branch, a missing ref and protection", async () => {
    const stub = await fresh("refs-delete", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        for (const [name, oid] of [
          ["refs/heads/main", A],
          ["refs/heads/topic", B],
          ["refs/heads/guarded", C],
        ] as const)
          RefsSql.apply(sql, [{ name, old: ZERO_OID, new: oid }], by, 1, true);
        Rules.put(sql, "guarded", { ...MIGRATED, reviews: null }, 11, 1);
      },
    );
    const remove = async (
      ref: string,
      headers: Record<string, string>,
    ): Promise<Response> =>
      stub.fetch(`https://repo/refs?ref=${encodeURIComponent(ref)}`, {
        method: "DELETE",
        headers,
      });
    // Anonymous readers never delete.
    expect((await remove("refs/heads/topic", {})).status).toBe(401);
    const gone = await remove("refs/heads/topic", await owner());
    expect(gone.status).toBe(200);
    const answer = await gone.json<{
      ref: string;
      oid: string;
      kept: number;
    }>();
    expect(answer).toMatchObject({ ref: "refs/heads/topic", oid: B });
    const missing = await remove("refs/heads/topic", await owner());
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      message: "Reference does not exist",
    });
    expect((await remove("refs/heads/a..b", await owner())).status).toBe(422);
    expect((await remove("refs/heads/main", await owner())).status).toBe(422);
    // Protection's allow_deletions off: refused as the push would be, in GitHub's words.
    const guarded = await remove("refs/heads/guarded", await owner());
    expect(guarded.status).toBe(422);
    expect((await guarded.json<{ message: string }>()).message).toMatch(
      /^Cannot delete this protected branch: /,
    );
    // Only a branch or a tag: another ref doesn't exist to this route.
    expect((await remove("refs/notes/commits", await owner())).status).toBe(
      422,
    );
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/topic&limit=1", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items[0]).toMatchObject({
      old: B,
      new: ZERO_OID,
      reason: "push",
      by: { accountId: 11, ownerId: null },
      kept: true,
    });
    // Its seq under another ref's name isn't it: 404, as main answered.
    const misnamed = await stub.fetch(
      `https://repo/refs/kept/${String(answer.kept)}/restore`,
      {
        method: "POST",
        headers: await owner(),
        body: JSON.stringify({
          name:
            "refs/archive/heads/other/20990101T000000Z-" + String(answer.kept),
        }),
      },
    );
    expect(misnamed.status).toBe(404);
    // Kept, so a restore undoes it.
    const back = await stub.fetch(
      `https://repo/refs/kept/${String(answer.kept)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(await back.json()).toEqual({ ref: "refs/heads/topic", oid: B });
  });

  it("judges a deletion and a restore by the push hooks, as git's push of them", async () => {
    const stub = await fresh("refs-hooks", "public");
    const engineCalls: EngineCall[] = [];
    const asked: string[] = [];
    // A hook on every ref that refuses whatever it's asked.
    const leaf: HooksService = {
      fetch: async (url) => {
        asked.push(new URL(url).pathname);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ran: true,
            ms: 1,
            result: ["refs/heads/topic", "refs/heads/old"].map((ref) => ({
              ref,
              verdict: { refuse: "frozen", by: "freeze" },
              runs: [
                { hook: "freeze", outcome: "refuse", message: null, ms: 1 },
              ],
              logs: [],
            })),
          }),
        };
      },
    };
    await runInDurableObject(
      stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        instance.ports = {
          ...instance.portsOf(),
          engine: engineHooks(engineCalls),
          hooks: leaf,
        };
        // Construction built the context with the Worker's ports: the next call builds it anew.
        instance.context = undefined;
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: ZERO_OID, new: B }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/old", old: ZERO_OID, new: C }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/old", old: C, new: ZERO_OID }],
          by,
          2,
          true,
        );
        PushHooksSql.writeRegistration(
          sql,
          {
            ref: "refs/heads/main",
            registration: {
              tree: D,
              bundle: E,
              permissions: null,
              hooks: [
                {
                  module: "register.ts",
                  name: "freeze",
                  event: "pre-receive",
                  ref: null,
                  // No path filter: every update to any ref, a deletion's too.
                  paths: null,
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
            },
            code: "export default 1;",
          },
          {
            act: actOf(11, null, { login: "octo" }),
            ref: "refs/heads/main",
            old: ZERO_OID,
            new: A,
            pull: null,
          },
          1,
        );
      },
    );
    const deleted = await stub.fetch(
      "https://repo/refs?ref=" + encodeURIComponent("refs/heads/topic"),
      { method: "DELETE", headers: await owner() },
    );
    expect(deleted.status).toBe(422);
    expect((await deleted.json<{ message: string }>()).message).toContain(
      "frozen",
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept?deleted=1", {
        headers: await owner(),
      })
    ).json<KeptPage>();
    const restored = await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(restored.status).toBe(422);
    expect((await restored.json<{ message: string }>()).message).toContain(
      "frozen",
    );
    // Nothing moved, and each refusal's run is recorded.
    const state = await runInDurableObject(
      stub,
      (_instance: RepoDomain, s: DurableObjectState) => ({
        topic: RefsSql.select(s.storage.sql, "refs/heads/topic")?.oid,
        old: RefsSql.select(s.storage.sql, "refs/heads/old")?.oid,
        runs: PushHooksSql.selectRuns(s.storage.sql, 10, null, true).map(
          (r) => r.outcome,
        ),
      }),
    );
    expect(state).toEqual({
      topic: B,
      old: undefined,
      runs: ["refuse", "refuse"],
    });
    expect(asked).toEqual(["/pre-receive", "/pre-receive"]);
  });

  it("refuses a restore over a protected branch that doesn't allow force pushes", async () => {
    const stub = await fresh("refs-restore-protected");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        Rules.put(sql, "main", { ...MIGRATED, reviews: null }, 11, 1);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          by,
          2,
          true,
        );
      },
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept", { headers: await owner() })
    ).json<KeptPage>();
    const refused = await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(refused.status).toBe(403);
    const body = await refused.json<{ message: string }>();
    expect(body.message).toContain("force pushes are not allowed");
    // The branch list says main is protected, and filters by it.
    const list = async (q: string): Promise<unknown> =>
      (
        await stub.fetch("https://repo/refs/branches" + q, {
          headers: await owner(),
        })
      ).json();
    expect(await list("?protected=true")).toEqual({
      items: [{ name: "main", oid: B, protected: true }],
      total: 1,
    });
    expect(await list("?protected=false")).toEqual({ items: [], total: 0 });
    expect(await list("?name=main")).toEqual({
      name: "main",
      oid: B,
      protected: true,
    });
    const none = await stub.fetch("https://repo/refs/branches?name=gone", {
      headers: await owner(),
    });
    expect(none.status).toBe(404);
  });

  it("lists a picker's refs with the default branch first, then the latest pushed", async () => {
    const stub = await fresh("refs-recent");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const push = (at: number, ...names: string[]): void => {
          RefsSql.apply(
            sql,
            names.map((name) => ({ name, old: ZERO_OID, new: A })),
            pushBy(7, 11),
            at,
            true,
          );
        };
        push(1, "refs/heads/main", "refs/heads/a-old", "refs/heads/b-old");
        push(1, "refs/tags/v1.0.0", "refs/tags/v1.1.0");
        push(2, "refs/heads/z-new");
        push(3, "refs/heads/gone");
        // Moved again, so it leads z-new though its name and first push come earlier.
        RefsSql.apply(
          sql,
          [
            { name: "refs/heads/b-old", old: A, new: B },
            { name: "refs/heads/gone", old: A, new: ZERO_OID },
          ],
          pushBy(7, 11),
          4,
          true,
        );
      },
    );
    const list = async (q: string): Promise<[string[], boolean]> => {
      const res = await stub.fetch("https://repo/refs?order=recent&" + q, {
        headers: await owner(),
      });
      expect(res.status).toBe(200);
      const page = await res.json<RefPage>();
      return [
        page.items.map((r) => r.name.replace(/^refs\/(heads|tags)\//, "")),
        page.next !== null,
      ];
    };
    expect(await list("prefix=refs/heads/")).toEqual([
      ["main", "b-old", "z-new", "a-old"],
      false,
    ]);
    // Stopping short keeps the newest, and says there are more.
    expect(await list("prefix=refs/heads/&limit=3")).toEqual([
      ["main", "b-old", "z-new"],
      true,
    ]);
    expect(await list("prefix=refs/tags/")).toEqual([
      ["v1.1.0", "v1.0.0"],
      false,
    ]);
    // Refs the log says nothing recent of still fill the list, by name.
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DELETE FROM ref_log");
      },
    );
    expect(await list("prefix=refs/heads/")).toEqual([
      ["main", "a-old", "b-old", "z-new"],
      false,
    ]);
    const paged = await stub.fetch(
      "https://repo/refs?order=recent&after=refs/heads/main",
      { headers: await owner() },
    );
    expect(paged.status).toBe(400);
  });

  it("takes a front's collab claim on the caller's seal, deciding as that caller", async () => {
    const stub = await fresh("refs-front");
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
      },
    );
    const sealed = (await owner())["authorization"]?.slice("Bearer ".length);
    const front = async (purpose: string): Promise<Record<string, string>> => ({
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose, on: sealed ?? "" },
        })),
    });
    const ok = await stub.fetch("https://repo/refs", {
      headers: await front("collab"),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json<RefPage>()).items.map((r) => r.name)).toEqual([
      "refs/heads/main",
    ]);
    // A route that takes no anonymous caller: another purpose is refused at the edge.
    const other = await stub.fetch("https://repo/refs/kept/1/restore", {
      method: "POST",
      headers: await front("reads"),
      body: "{}",
    });
    expect(other.status).toBe(401);
    const kept = await stub.fetch("https://repo/refs/kept/1/restore", {
      method: "POST",
      headers: await front("collab"),
      body: "{}",
    });
    expect(kept.status).toBe(404);
  });
});
