// A fork pull's head stored in its base (src/forks/forks-copy.ts): one copy queued at most, of the head
// as it is when it runs; what each answer of the engine, the fork and the payer leaves on the pull;
// and what a read borrows once the head is stored here. The engine and the fork are fakes: the objects
// themselves are tests/system/fork-pulls.test.ts's, with real git.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { AdoptRequest, AdoptResult } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import { codeGrant } from "../src/code/code-ops.ts";
import * as ForksCopy from "../src/forks/forks-copy.ts";
import type * as ForksPort from "../src/forks/forks-port.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as GitSql from "../src/git/git-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { portsFromEnv } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { acting } from "./fixtures/collab-world.ts";
import { listPack } from "./fixtures/packs.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const MAIN = oid(0x9999);
const FORK = 99_001;
const FORK_PACK = `r${String(FORK)}/f1.pack`;

const adopted = (more: Partial<AdoptResult> = {}): AdoptResult => ({
  key: "",
  objects: 3,
  bytes: 120,
  duplicates: 0,
  commits: [],
  fastForward: true,
  tooLarge: false,
  headMissing: false,
  forgotten: [],
  ...more,
});

/** What a case drives: the base, its fakes' answers, and what was asked of them. */
interface World {
  readonly context: Repo.Context;
  readonly number: number;
  readonly asks: AdoptRequest[];
  /** The fork's loans asked for. */
  loans: number;
  lend: () => Awaited<ReturnType<ForksPort.Port["lend"]>>;
  adopt: (req: AdoptRequest) => AdoptResult;
  reserve: () => Awaited<ReturnType<Tenant.Port["reserve"]>>;
  /** The copies queued now, by their due time. */
  queued: () => ForksCopy.CopyHeadMessage[];
  /** Run the next copy queued, as the queue does. */
  step: () => Promise<void>;
  /** The pull follows a push to its head's branch. */
  push: (head: string) => void;
  copy: () => unknown;
}

/** A repository of `account`'s with main at MAIN, and a pull from fork FORK's `feature` at oid(1). */
async function world(
  account: number,
  run: (w: World) => Promise<void>,
  role: "admin" | "read" = "admin",
): Promise<void> {
  await applyDirectory(env.directory);
  const login = "copier" + String(account);
  await addAccount(env.directory, { id: account, login });
  const on = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: account,
      login,
      owner: null,
      chain: [],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    },
  });
  const made = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "create", on },
          })),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: account },
        name: "base",
        visibility: "private",
      }),
    }),
    env,
    {
      tenant: {
        ...portsFromEnv(env).tenant,
        reserve: async () => ({ ok: true, reservationId: "made" }),
        settle: async () => {},
      },
    },
  );
  expect(made.status).toBe(201);
  const { repoId } = await made.json<{ repoId: number }>();
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, async (instance: RepoDomain) => {
    const real = instance.portsOf();
    const asks: AdoptRequest[] = [];
    const fakes: Pick<World, "loans" | "lend" | "adopt" | "reserve"> = {
      loans: 0,
      lend: () => ({ keys: [FORK_PACK] }),
      adopt: () => adopted(),
      reserve: () => ({ ok: true, reservationId: "r" }),
    };
    instance.ports = {
      ...real,
      tenant: { ...real.tenant, reserve: async () => fakes.reserve() },
      forks: {
        ...real.forks,
        lend: async () => {
          fakes.loans++;
          return fakes.lend();
        },
      },
      engine: {
        ...real.engine,
        adopt: async (req) => {
          asks.push(req);
          return fakes.adopt(req);
        },
      },
    };
    instance.context = undefined;
    const context = instance.initContext();
    if (context === undefined) throw new Error("no base");
    const { sql } = context;
    const number = context.storage.transactionSync(() => {
      RefsSql.apply(
        sql,
        [{ name: "refs/heads/main", old: ZERO_OID, new: MAIN }],
        { act: Acts.nobody, reason: "push", session: null },
        Date.now(),
        false,
      );
      listPack(
        sql,
        {
          key: `r${String(repoId)}/p1.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "pusher",
          cut: null,
          merged: null,
        },
        Date.now(),
      );
      ForksSql.setNetwork(sql, repoId);
      const pull = PullsOps.openPull(
        { context, claims: undefined, iss: undefined },
        acting(account, role),
        {
          create: {
            title: "From the fork",
            head: { ref: "feature", oid: oid(1), repoId: FORK },
            base: { ref: "main", repoId },
          },
          mentions: [],
        },
        Date.now(),
      );
      ForksCopy.askCopy(context, pull.number, Date.now());
      return pull.number;
    });
    const queued = (): ForksCopy.CopyHeadMessage[] =>
      sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'forks/copy-head' ORDER BY messageId",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as ForksCopy.CopyHeadMessage);
    // The same object as the fakes, so what a case sets on it they answer.
    const w: World = Object.assign(fakes, {
      context,
      number,
      asks,
      queued,
      step: async () => {
        const [m] = queued();
        if (m === undefined) throw new Error("no copy queued");
        await ForksCopy.copyHeadStep(context, m);
        sql.exec(
          "DELETE FROM actor_queue WHERE messageId = (SELECT MIN(messageId) FROM actor_queue WHERE type = 'forks/copy-head')",
        );
      },
      push: (head: string) => {
        context.storage.transactionSync(() => {
          PullsSql.update(sql, { number, headOid: head });
          ForksCopy.askCopy(context, number, Date.now());
        });
      },
      copy: () => PullsSql.select(sql, repoId, number)?.headCopy,
    });
    try {
      await run(w);
    } finally {
      instance.ports = real;
      instance.context = undefined;
    }
  });
}

describe("a fork pull's head, stored in its base", () => {
  /** The account of each case below: its repository's name is taken once. */
  let each = 4420;
  it("copies a burst of pushes once, at the head as it is then, and reads no more from the fork", async () => {
    await world(4401, async (w) => {
      expect(w.copy()).toEqual({ oid: null, missing: null });
      for (let i = 2; i <= 21; i++) w.push(oid(i));
      expect(w.queued()).toHaveLength(1);
      await w.step();
      expect(w.asks).toHaveLength(1);
      expect(w.asks[0]).toMatchObject({
        source: `r${String(FORK)}`,
        from: [FORK_PACK],
        head: [oid(21)],
        have: [MAIN],
        maxBytes: ForksCopy.MAX_PULL_BYTES,
      });
      expect(w.copy()).toEqual({ oid: oid(21), missing: null });
      expect(w.queued()).toEqual([]);
      const packs = PacksSql.select(w.context.sql);
      expect(packs).toHaveLength(2);

      // The head and the base's tip are stored here: nothing is borrowed, whatever the fork says.
      w.loans = 0;
      w.lend = () => "unreadable";
      const grant = await codeGrant(w.context, null, "code", w.number, [
        MAIN,
        oid(21),
      ]);
      expect(grant.scope.keys).toEqual(packs.map((p) => p.key));
      expect(w.loans).toBe(0);
      // git fetch finds it too.
      expect(
        GitSql.selectAdvertised(
          w.context.sql,
          w.context.entity.repoId,
          ["refs/pull/"],
          false,
        ),
      ).toEqual([{ name: `refs/pull/${String(w.number)}/head`, oid: oid(21) }]);
    });
  });

  it("asks again for a head that moved during its copy, naming the one it stored, and counts both against the limit", async () => {
    await world(4402, async (w) => {
      w.adopt = () => {
        w.push(oid(2));
        return adopted();
      };
      await w.step();
      expect(w.copy()).toEqual({ oid: oid(1), missing: null });
      expect(w.queued()).toHaveLength(1);
      w.adopt = () => adopted({ objects: 0, bytes: 0 });
      await w.step();
      expect(w.asks[1]).toMatchObject({
        head: [oid(2)],
        have: [MAIN, oid(1)],
        maxBytes: ForksCopy.MAX_PULL_BYTES - 120,
      });
      // Nothing new to store: the head is here already.
      expect(w.copy()).toEqual({ oid: oid(2), missing: null });
      expect(w.queued()).toEqual([]);
    });
  });

  it("keeps the stored head as a root of reclaim until the next one is stored", async () => {
    await world(4403, async (w) => {
      const isRoot = (o: string): boolean =>
        PacksSql.isRoot(w.context.sql, PullsSql.ROOTS, o);
      await w.step();
      // A force push: the pull's own root is the new head, which is still the fork's.
      w.push(oid(2));
      expect([isRoot(oid(1)), isRoot(oid(2))]).toEqual([true, true]);
      await w.step();
      expect([isRoot(oid(1)), isRoot(oid(2))]).toEqual([false, true]);
    });
  });

  it("names the pull whose stored head holds a commit being removed, and lets go of it with the pull's", async () => {
    await world(4407, async (w) => {
      const { sql } = w.context;
      await w.step();
      w.push(oid(2));
      const old = JSON.stringify([oid(1)]);
      const at = [{ number: w.number, oid: oid(1) }];
      expect(PullsSql.selectPullsAt(sql, old, "open")).toEqual(at);
      sql.exec("UPDATE issues SET state = 'closed' WHERE number = ?", w.number);
      expect(PullsSql.selectPullsAt(sql, old, "open")).toEqual([]);
      expect(PullsSql.selectPullsAt(sql, old, "done")).toEqual(at);
      w.context.storage.transactionSync(() =>
        PullsSql.letGo(sql, w.number, Date.now()),
      );
      expect(PacksSql.isRoot(sql, PullsSql.ROOTS, oid(1))).toBe(false);
      expect(ForksSql.holdsHead(sql, w.number, oid(1))).toBe(false);
      // The copy its push had queued stores nothing again, and none is asked for.
      const asked = w.asks.length;
      await w.step();
      w.context.storage.transactionSync(() => {
        ForksCopy.askCopy(w.context, w.number, Date.now());
      });
      expect(w.asks).toHaveLength(asked);
      expect(w.queued()).toEqual([]);
    });
  });

  it.each([
    ["stores it", () => adopted()],
    [
      "fails",
      () => {
        throw new HttpError({ status: 503, message: "engine asleep" });
      },
    ],
  ])(
    "brings nothing back when a removal lets go of the pull while its copy runs, and the copy %s",
    async (_, answer) => {
      each += 1;
      await world(each, async (w) => {
        const { sql } = w.context;
        const packs = PacksSql.select(sql).length;
        sql.exec(
          "UPDATE issues SET state = 'closed' WHERE number = ?",
          w.number,
        );
        w.adopt = () => {
          w.context.storage.transactionSync(() =>
            PullsSql.letGo(sql, w.number, Date.now()),
          );
          return answer();
        };
        await w.step();
        expect(w.asks).toHaveLength(1);
        expect(PacksSql.select(sql)).toHaveLength(packs);
        expect(ForksSql.selectPullHead(sql, w.number)).toBeUndefined();
        expect(w.queued()).toEqual([]);
      });
    },
  );

  it("stores only so much for authors who can't write here, in all, and more for one who can", async () => {
    const most = ForksCopy.MAX_OUTSIDE_BYTES;
    await world(
      4409,
      async (w) => {
        const { sql } = w.context;
        ForksSql.addOutsideBytes(sql, most - 150);
        await w.step();
        expect(w.asks[0]).toMatchObject({ maxBytes: 150 });
        expect(ForksSql.outsideBytes(sql)).toBe(most - 30);
        w.adopt = () => adopted({ objects: 0, tooLarge: true });
        w.push(oid(2));
        await w.step();
        expect(w.asks[1]).toMatchObject({ maxBytes: 30 });
        expect(w.copy()).toEqual({ oid: oid(1), missing: "repo-limit" });
        // With nothing left, the engine isn't asked.
        ForksSql.addOutsideBytes(sql, 30);
        w.push(oid(3));
        await w.step();
        expect(w.asks).toHaveLength(2);
        expect(w.copy()).toEqual({ oid: oid(1), missing: "repo-limit" });
      },
      "read",
    );
    await world(4410, async (w) => {
      ForksSql.addOutsideBytes(w.context.sql, most);
      await w.step();
      expect(w.copy()).toEqual({ oid: oid(1), missing: null });
      expect(ForksSql.outsideBytes(w.context.sql)).toBe(most);
    });
  });

  it("asks for the copy of a pull opened before copies were made when it's first read", async () => {
    await world(4408, async (w) => {
      const { sql } = w.context;
      sql.exec("DELETE FROM fork_pull_heads");
      sql.exec("DELETE FROM actor_queue WHERE type = 'forks/copy-head'");
      const read = () => codeGrant(w.context, null, "code", w.number, [oid(1)]);
      await read();
      await read();
      expect(w.queued()).toHaveLength(1);
      await w.step();
      expect(w.copy()).toEqual({ oid: oid(1), missing: null });
    });
  });

  it.each([
    ["too-large", { adopt: () => adopted({ objects: 0, tooLarge: true }) }],
    ["gone", { adopt: () => adopted({ objects: 0, headMissing: true }) }],
    ["unreadable", { lend: () => "unreadable" as const }],
    ["unreadable", { lend: () => "refused" as const }],
    // The owner's plan is full: they hear of it, and the pull's readers don't.
    ["failed", { reserve: () => ({ ok: false, message: "full" }) }],
  ])(
    "says a head isn't stored: %s, and tries no more until it moves (%#)",
    async (missing, answers) => {
      each += 1;
      await world(each, async (w) => {
        await w.step();
        w.push(oid(2));
        const before = { lend: w.lend, adopt: w.adopt, reserve: w.reserve };
        Object.assign(w, answers);
        await w.step();
        expect(w.copy()).toEqual({ oid: oid(1), missing });
        expect(w.queued()).toEqual([]);
        // The next push says nothing of the last one's, and stores its head.
        Object.assign(w, before);
        w.push(oid(3));
        expect(w.copy()).toEqual({ oid: oid(1), missing: null });
        await w.step();
        expect(w.copy()).toEqual({ oid: oid(3), missing: null });
      });
    },
  );

  it("retries a failure a fixed number of times, then says so; a push meanwhile doesn't wait", async () => {
    await world(4405, async (w) => {
      w.adopt = () => {
        throw new HttpError({ status: 503, message: "engine asleep" });
      };
      await w.step();
      const [retry] = w.queued();
      expect(retry).toMatchObject({ tries: 1 });
      expect(retry?.at).toBeGreaterThan(Date.now());
      expect(w.copy()).toEqual({ oid: null, missing: null });
      // A push asks for a copy now: the waiting message finds another has it, and ends.
      w.push(oid(2));
      expect(w.queued()).toHaveLength(2);
      const asked = w.asks.length;
      await w.step();
      expect(w.asks).toHaveLength(asked);
      for (let i = 0; i < ForksCopy.COPY_TRIES; i++) await w.step();
      expect(w.queued()).toEqual([]);
      expect(w.copy()).toEqual({ oid: null, missing: "failed" });
    });
  });

  it("falls back to the stored head when the fork no longer lends, and refuses only what isn't stored", async () => {
    await world(4406, async (w) => {
      const keys = async (
        reading: readonly string[] | null,
      ): Promise<readonly string[]> =>
        (await codeGrant(w.context, null, "code", w.number, reading)).scope
          .keys;
      const own = (): string[] =>
        PacksSql.select(w.context.sql).map((p) => p.key);
      // Not stored yet: read from the fork.
      expect(await keys([MAIN, oid(1)])).toEqual([...own(), FORK_PACK]);
      await w.step();
      // A commit that may not be stored (a burst's middle): the fork is asked.
      expect(await keys([oid(7), oid(1)])).toEqual([...own(), FORK_PACK]);
      w.lend = () => "unreadable";
      expect(await keys([oid(7), oid(1)])).toEqual(own());
      expect(await keys(null)).toEqual(own());
      // The head moved and its copy never ran: the last one reads, the new one can't.
      w.push(oid(2));
      expect(await keys([MAIN, oid(1)])).toEqual(own());
      await expect(keys([MAIN, oid(2)])).rejects.toMatchObject({ status: 422 });
    });
  });
});
