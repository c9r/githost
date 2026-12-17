// A deletion's or forced update's mark, cleared by a reach check (packs/moved-ops.ts): each visible
// pack is marked for the very tip that moved away, and the mark goes once the refs as they are reach
// that tip again. Never wholesale: a ref deleted, or a tip kept again, between the engine's answer
// and the clear keeps its own mark.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { CodeActions } from "@githost/engine/contract";
import type * as Engine from "../src/repo/engine-port.ts";
import * as MovedOps from "../src/packs/moved-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { addRepo } from "./directory.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const MAIN = "2".repeat(40);
const LANDED = "a".repeat(40);
const THROUGH = "b".repeat(40);
const QUEUE = "c".repeat(40);
const PULL = "d".repeat(40);
const ZERO = "0".repeat(40);

/** What the engine is asked, and how it answers: `known` by tip, or throws when it's "down". */
interface Reach {
  readonly known: Map<string, boolean | "error">;
  readonly asked: { oid: string; tips: string[] }[];
  down: boolean;
  /** Run inside the call, as a write landing between the engine's answer and the clear. */
  meanwhile?: ((c: Repo.Context) => void) | undefined;
}

const reaches = new Map<number, Reach>();

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/**
 * A repository with main, a branch at LANDED, a merge queue branch and an open pull's head, two
 * packs listed, and an engine answering `reach` from `reaches`.
 */
async function repository(repoId: number): Promise<Reach> {
  const reach: Reach = { known: new Map(), asked: [], down: false };
  reaches.set(repoId, reach);
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        code<T>(
          _granted: unknown,
          action: string,
          params: Record<string, unknown>,
        ) {
          if (action !== "reach")
            return Promise.reject(
              new Error("unexpected engine call: " + action),
            );
          if (reach.down) return Promise.reject(new Error("engine down"));
          const oid = String(params["oid"]);
          const tips = params["tips"];
          reach.asked.push({
            oid,
            tips: Array.isArray(tips) ? tips.map(String) : [],
          });
          const context = instance.initContext();
          if (reach.meanwhile !== undefined && context !== undefined)
            reach.meanwhile(context);
          const known = reach.known.get(oid) ?? false;
          const answer: Engine.Answer<CodeActions["reach"]["answer"]> =
            known === "error"
              ? { ok: false, status: 422, message: "past compare's caps" }
              : { ok: true, value: { kind: "commit", known, forward: null } };
          // The fake's answer is the engine's JSON for reach, which the caller types (as the port's).
          return Promise.resolve(answer as Engine.Answer<T>);
        },
      },
    };
  });
  const name = "moved" + String(repoId);
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, ({ sql }) => {
    sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?1, NULL), ('refs/heads/landed', ?2, NULL), " +
        "('refs/heads/gh-readonly-queue/main/pr-1-x', ?3, NULL), ('refs/pull/7/head', ?4, NULL)",
      MAIN,
      LANDED,
      QUEUE,
      PULL,
    );
    for (const n of [1, 2])
      listPack(
        sql,
        {
          key: `r${String(repoId)}/p${String(n)}.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
  });
  return reach;
}

/** Ref `ref` deleted from `old` as applyRefs does it: its row goes, the ref_log keeps it, packs are marked. */
function deleted(c: Repo.Context, ref: string, old: string): void {
  c.sql.exec("DELETE FROM refs WHERE name = ?", ref);
  c.sql.exec(
    "INSERT INTO ref_log (ref, old, new, at, replaced) VALUES (?, ?, ?, 3, 1)",
    ref,
    old,
    ZERO,
  );
  ReclaimOps.noteHidden(c.sql, { kept: [old], moved: false }, Date.now());
}

const strays = (c: Repo.Context): (readonly string[] | undefined)[] =>
  PacksSql.select(c.sql).map((p) => p.stray);

const check = (c: Repo.Context): Promise<void> =>
  MovedOps.reach(c, { type: "packs/moved-reach" });

describe("a move's mark, cleared by a reach check", () => {
  it("marks each pack for the tip that moved away, readable by id, and clears it once main reaches the tip", async () => {
    const reach = await repository(4511);
    reach.known.set(LANDED, true);
    await inRepo(4511, async (c) => {
      deleted(c, "refs/heads/landed", LANDED);
      expect(strays(c)).toEqual([["moved:" + LANDED], ["moved:" + LANDED]]);
      // A read by id may still be given what they hold (a kept tip's commits).
      expect(PacksSql.selectReadable(c.sql).fresh).toHaveLength(2);
      // The check is queued once, however many moves mark meanwhile.
      expect(PacksSql.selectWork(c.sql, "moved-reach")).toBeDefined();
      await check(c);
      expect(strays(c)).toEqual([undefined, undefined]);
      expect(PacksSql.selectWork(c.sql, "moved-reach")).toBeUndefined();
    });
    // Asked against the refs whose own move away marks again: not the queue's, not a pull's head.
    expect(reach.asked).toEqual([{ oid: LANDED, tips: [MAIN] }]);
  });

  it("leaves to the scan a tip no ref reaches, or one the engine can't say of, and doesn't ask again", async () => {
    const reach = await repository(4512);
    reach.known.set(THROUGH, "error");
    await inRepo(4512, async (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/through', ?, NULL)",
        THROUGH,
      );
      deleted(c, "refs/heads/landed", LANDED);
      deleted(c, "refs/heads/through", THROUGH);
      await check(c);
      expect(strays(c)).toEqual([["moved"], ["moved"]]);
      expect(PacksSql.selectReadable(c.sql).fresh).toHaveLength(2);
      await check(c);
    });
    expect(reach.asked.map((a) => a.oid)).toEqual([LANDED, THROUGH]);
  });

  it("keeps the mark of a ref deleted between the engine's answer and the clear (T reached through Y, then Y deleted)", async () => {
    const reach = await repository(4513);
    reach.known.set(LANDED, true);
    await inRepo(4513, async (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/through', ?, NULL)",
        THROUGH,
      );
      deleted(c, "refs/heads/landed", LANDED);
      // LANDED is reached only through THROUGH, which goes before the clear.
      reach.meanwhile = (inner) => {
        reach.meanwhile = undefined;
        deleted(inner, "refs/heads/through", THROUGH);
      };
      await check(c);
      // LANDED's own mark is cleared; THROUGH's stays, so neither pack is streamed whole.
      expect(strays(c)).toEqual([["moved:" + THROUGH], ["moved:" + THROUGH]]);
      // And THROUGH's turn comes: nothing reaches it, so it's left to the scan.
      await check(c);
      expect(strays(c)).toEqual([["moved"], ["moved"]]);
    });
    expect(reach.asked.map((a) => a.oid)).toEqual([LANDED, THROUGH]);
  });

  it("keeps the mark of a tip kept again between the engine's answer and the clear", async () => {
    const reach = await repository(4514);
    reach.known.set(LANDED, true);
    await inRepo(4514, async (c) => {
      deleted(c, "refs/heads/landed", LANDED);
      // A ref at LANDED itself, which is what reached it, is deleted meanwhile.
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/again', ?, NULL)",
        LANDED,
      );
      reach.meanwhile = (inner) => {
        reach.meanwhile = undefined;
        deleted(inner, "refs/heads/again", LANDED);
      };
      await check(c);
      expect(strays(c)).toEqual([["moved:" + LANDED], ["moved:" + LANDED]]);
    });
  });

  it("asks at most MAX_MOVED_REACH tips a turn, then the rest in the next", async () => {
    const reach = await repository(4515);
    const tips = Array.from({ length: MovedOps.MAX_MOVED_REACH + 2 }, (_, i) =>
      String(i).padStart(40, "7"),
    );
    for (const t of tips) reach.known.set(t, true);
    await inRepo(4515, async (c) => {
      for (const [i, t] of tips.entries()) {
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          "refs/heads/t" + String(i),
          t,
        );
        deleted(c, "refs/heads/t" + String(i), t);
      }
      await check(c);
      expect(reach.asked).toHaveLength(MovedOps.MAX_MOVED_REACH);
      expect(PacksSql.selectWork(c.sql, "moved-reach")).toBeDefined();
      expect(strays(c)[0]).toHaveLength(2);
      await check(c);
      expect(strays(c)).toEqual([undefined, undefined]);
    });
    expect(reach.asked.map((a) => a.oid)).toEqual(tips);
  });

  it("leaves every mark as it is when the engine can't be asked", async () => {
    const reach = await repository(4516);
    reach.down = true;
    await inRepo(4516, async (c) => {
      deleted(c, "refs/heads/landed", LANDED);
      await check(c);
      expect(strays(c)).toEqual([["moved:" + LANDED], ["moved:" + LANDED]]);
    });
  });

  it("past MAX_STRAY named tips, a pack takes MOVED_TIP, and a mark nobody can name is never folded away", async () => {
    await repository(4517);
    await inRepo(4517, (c) => {
      const many = Array.from({ length: 70 }, (_, i) =>
        i.toString(16).padStart(40, "e"),
      );
      PacksSql.markMoved(c.sql, many);
      const [first] = strays(c);
      expect(first).toHaveLength(65);
      expect(first?.at(-1)).toBe(PacksSql.MOVED_TIP);
      // An object id's mark (a refused ref's) isn't readable by id.
      c.sql.exec(
        "UPDATE packs SET stray = ? WHERE key = ?",
        "f".repeat(40),
        "r4517/p2.pack",
      );
      expect(PacksSql.selectReadable(c.sql).fresh).toEqual(["r4517/p1.pack"]);
    });
  });
});
