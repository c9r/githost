// Forks, end to end in the Workers runtime (program projects/platform/notebooks/forks.md): RepoService's
// POST /forks (the claim, the reservation, the parent's snapshot on the caller's seal, the network
// ledger's borrow, the fork's construction), the fork's refs copy past the first page, the
// parent's list, and the ledger's release rules a purge relies on.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { Principal } from "@githost/lib/claims";
import type * as Forks from "../src/forks/forks.ts";
import * as ForksAdopt from "../src/forks/forks-adopt.ts";
import * as ForksOps from "../src/forks/forks-ops.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as GitSql from "../src/git/git-sql.ts";
import type { NetworkDomain } from "../src/network/network-domain.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import { codeGrant } from "../src/code/code-ops.ts";
import { portsFromEnv } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { withCollab } from "./fixtures/collab-world.ts";
import { listPack } from "./fixtures/packs.ts";
import { testSeal } from "./seal.ts";

const OWNER = 4301;

function user(id: number, login: string): Principal {
  return {
    kind: "user",
    id,
    login,
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
}

/** A Tenant that reserves and settles everything: forks' admission is a create's. */
const tenant: Tenant.Port = {
  role: () => Promise.reject(new Error("an owner's reads ask no role")),
  roles: () => Promise.reject(new Error("no roles batch here")),
  grant: () => Promise.reject(new Error("no grant reads here")),
  reserve: async (_t, body) => ({
    ok: true,
    reservationId: "res-" + String(body.repoId),
  }),
  chargeCi: () => Promise.resolve(),
  places: () => Promise.reject(new Error("no places here")),
  admitCi: () => Promise.resolve({ ok: true as const }),
  settle: async () => {},
  deliver: async (_t, b) => ({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
  removeStatus: () => Promise.resolve(),
  audit: () => Promise.resolve(),
  unlist: async () => {},
  usage: () =>
    Promise.resolve({
      limits: { unlimited: true as const, plan: "none" },
      usage: {
        storageBytes: 0,
        reservedBytes: 0,
        repoCount: 0,
        ciSeconds: 0,
        period: "",
        engineSeconds: 0,
      },
      warnings: [],
    }),
  teamIds: async () => [],
  expandTeams: async () => ({ members: [], next: null }),
  approvers: () => Promise.resolve([]),
  owns: async () => false,
  issueTypes: async () => [],
};

async function seal(who: Principal): Promise<string> {
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who });
}

/** api's create claim on `who`'s seal. */
async function createClaim(who: Principal): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await seal(who) },
  });
}

async function service(
  path: string,
  claim: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await handleRepoService(
    new Request("https://repo" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
    { tenant },
  );
  return { status: res.status, body: await res.json() };
}

function domain(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** Seed `repoId` with `count` branches (refs/heads/b0000 …) and the pack `key`. */
async function seed(repoId: number, count: number, key: string): Promise<void> {
  await runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const commands = Array.from({ length: count }, (_v, i) => ({
        name: "refs/heads/b" + String(i).padStart(4, "0"),
        old: ZERO_OID,
        new: oid(i + 1),
      }));
      commands.push({ name: "refs/heads/main", old: ZERO_OID, new: oid(9999) });
      RefsSql.apply(
        sql,
        commands,
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        Date.now(),
        false,
      );
      addPack(sql, key);
    },
  );
}

function addPack(sql: DurableObjectState["storage"]["sql"], key: string): void {
  listPack(
    sql,
    {
      key,
      objects: 10,
      bytes: 1000,
      duplicates: 0,
      agent: "pusher",
      cut: null,
      merged: null,
    },
    Date.now(),
  );
}

/** Run `repoId`'s queue now, scheduled messages too, with the Worker's ports and the fake Tenant. */
async function drain(repoId: number): Promise<void> {
  await runInDurableObject(
    domain(repoId),
    async (instance: RepoDomain, state: DurableObjectState) => {
      instance.ports = { ...instance.portsOf(), tenant };
      instance.context = undefined;
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    },
  );
}

interface Seen {
  readonly network: number | undefined;
  readonly parentId: number | null;
  readonly packs: readonly string[];
  readonly refs: number;
}

async function seen(repoId: number): Promise<Seen> {
  return runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      return {
        network: ForksSql.selectNetwork(sql),
        parentId: RepoSql.select(sql)?.parentId ?? null,
        packs: PacksSql.select(sql).map((p) => p.key),
        refs: RefsSql.count(sql).branches,
      };
    },
  );
}

async function borrows(networkId: number): Promise<string[]> {
  return runInDurableObject(
    env.NetworkDomain.getByName("n" + String(networkId)),
    (_: NetworkDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ row: string }>(
          "SELECT key || '@' || holder AS row FROM pack_borrows ORDER BY row",
        )
        .toArray()
        .map((r) => r.row),
  );
}

const isCreated = (v: unknown): v is Forks.Created =>
  typeof v === "object" && v !== null && "networkId" in v;

/** Whether a repository advertises pull `number`'s head, as upload-pack's refs say it. */
function advertisesPull(
  sql: SqlStorage,
  repoId: number,
  number: number,
): boolean {
  return GitSql.selectAdvertised(sql, repoId, undefined, false).some(
    (r) => r.name === `refs/pull/${String(number)}/head`,
  );
}

describe("forks", () => {
  it("forks a repository: its refs and packs lent, the ledger told, the rest of its refs copied", async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: OWNER, login: "upstreamer" });
    const claim = await createClaim(user(OWNER, "upstreamer"));
    const made = await service("/repos", claim, {
      owner: { id: OWNER },
      name: "upstream",
      visibility: "public",
    });
    expect(made.status).toBe(201);
    const parentId = (made.body as { repoId: number }).repoId;
    const first = `r${String(parentId)}/p1.pack`;
    // 1,005 branches and main: the snapshot carries 1,000 names, the copy the rest.
    await seed(parentId, 1005, first);

    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: OWNER },
      name: "upstream-fork",
    });
    expect(forked.status).toBe(202);
    if (!isCreated(forked.body)) throw new Error("not a fork's answer");
    const forkId = forked.body.repoId;
    expect(forked.body).toEqual({
      repoId: forkId,
      name: "upstream-fork",
      owner: { id: OWNER },
      parentId,
      networkId: parentId,
    });

    // The parent joined the network its own id names, and the fork is in it, borrowing its pack.
    expect((await seen(parentId)).network).toBe(parentId);
    const fresh = await seen(forkId);
    expect(fresh).toMatchObject({
      network: parentId,
      parentId,
      packs: [first],
      // The first 1,000 names, and the default branch wherever it sorts.
      refs: 1001,
    });
    expect(await borrows(parentId)).toEqual([`${first}@${String(forkId)}`]);

    // A pack the parent stored since: the copy step meets it, borrows it, and lists it.
    const second = `r${String(parentId)}/p2.pack`;
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) =>
        addPack(state.storage.sql, second),
    );
    await drain(forkId);
    const copied = await seen(forkId);
    expect(copied.refs).toBe(1006);
    expect(copied.packs).toEqual([first, second]);
    expect(await borrows(parentId)).toEqual([
      `${first}@${String(forkId)}`,
      `${second}@${String(forkId)}`,
    ]);

    // The parent lists it, newest first, by keyset.
    const listed = await domain(parentId).fetch(
      "https://repo/forks?per_page=10",
      {
        headers: {
          authorization: "Bearer " + (await seal(user(OWNER, "upstreamer"))),
        },
      },
    );
    expect(listed.status).toBe(200);
    const list = await listed.json<Forks.List>();
    expect(list.forks.map((f) => f.repoId)).toEqual([forkId]);
    expect(list.next).toBeNull();

    // merge-upstream: the parent's main moved on, with a new pack; the fork fast-forwards to it.
    const ahead = oid(0xa11);
    const third = `r${String(parentId)}/p4.pack`;
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: oid(9999), new: ahead }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
        addPack(state.storage.sql, third);
      },
    );
    // How far behind it is, before it's synced: the engine's counts, over the parent's packs too.
    const standing = async (
      who: string | null,
      branch = "main",
      unreadable = false,
    ): Promise<{
      status: number;
      body: unknown;
      compared: unknown[];
    }> => {
      const compared: unknown[] = [];
      await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
        const ports = instance.portsOf();
        instance.ports = {
          ...ports,
          ...(unreadable
            ? {
                forks: { ...ports.forks, upstream: async () => "unreadable" },
              }
            : {}),
          engine: {
            ...ports.engine,
            code: async <T>(_: unknown, action: string, params: object) => {
              compared.push({ action, params });
              return {
                ok: true as const,
                value: { aheadBy: 0, behindBy: 3 } as T,
              };
            },
          },
        };
        instance.context = undefined;
      });
      const res = await domain(forkId).fetch(
        "https://repo/forks/upstream?branch=" + branch,
        who === null
          ? {}
          : {
              headers: {
                authorization: "Bearer " + (await seal(user(OWNER, who))),
              },
            },
      );
      const body = await res.json();
      await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
        instance.ports = undefined;
        instance.context = undefined;
      });
      return { status: res.status, body, compared };
    };
    const stands = await standing("upstreamer");
    expect(stands.status).toBe(200);
    expect(stands.body).toEqual({
      parentId,
      branch: "main",
      counts: { ahead: 0, behind: 3 },
    });
    expect(stands.compared).toEqual([
      {
        action: "compare",
        params: {
          base: ahead,
          head: oid(9999),
          page: 1,
          perPage: 1,
          files: false,
          hl: false,
        },
      },
    ]);
    // Nor does one who can't read the parent, or is signed out, learn how far the parent has moved.
    for (const hidden of [
      await standing("upstreamer", "main", true),
      await standing(null),
    ]) {
      expect(hidden.body).toEqual({ parentId, branch: "main", counts: null });
      expect(hidden.compared).toEqual([]);
    }
    // A branch it doesn't have has nothing to compare, and asks nobody.
    const none = await standing("upstreamer", "nothing-here");
    expect(none.body).toEqual({
      parentId,
      branch: "nothing-here",
      counts: null,
    });
    expect(none.compared).toEqual([]);

    // The parent compares its main with the fork's: the fork's branch read there, its packs lent for
    // the one read, which is never kept where the parent's other readers would be given it.
    const across = async (
      headRepoId: number | null,
      head: string,
      who: string | null = "upstreamer",
      forks: Partial<ReturnType<typeof portsFromEnv>["forks"]> = {},
    ): Promise<{ body: unknown; compared: unknown[]; keys: unknown[] }> => {
      const compared: unknown[] = [];
      const keys: unknown[] = [];
      await runInDurableObject(domain(parentId), (instance: RepoDomain) => {
        const ports = instance.portsOf();
        instance.ports = {
          ...ports,
          forks: { ...ports.forks, ...forks },
          engine: {
            ...ports.engine,
            code: async <T>(
              grant: { scope: { keys: readonly string[] } },
              action: string,
              params: { base?: unknown; head?: unknown },
            ) => {
              compared.push([action, params.base, params.head]);
              keys.push(JSON.stringify(grant));
              return { ok: true as const, value: { commits: [] } as T };
            },
          },
        };
        instance.context = undefined;
      });
      const res = await domain(parentId).fetch("https://repo/code/compare", {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub:
                who === null
                  ? { kind: "service", purpose: "code", anonymous: true }
                  : {
                      kind: "service",
                      purpose: "code",
                      on: await seal(user(OWNER, who)),
                    },
            })),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repo: { owner: "upstreamer", name: "upstream" },
          params: { base: "main", head },
          headRepoId,
        }),
      });
      const body = await res.json();
      await runInDurableObject(domain(parentId), (instance: RepoDomain) => {
        instance.ports = undefined;
        instance.context = undefined;
      });
      return { body, compared, keys };
    };
    // Both public, so a visitor reads it too; asked twice, the engine answers twice.
    for (const who of ["upstreamer", null]) {
      const read = await across(forkId, "main", who);
      expect(read.body).toMatchObject({
        ok: true,
        value: { baseRef: "refs/heads/main", headRef: "refs/heads/main" },
      });
      expect(read.compared).toEqual([["compare", ahead, oid(9999)]]);
      expect(read.keys[0]).toContain(second);
    }
    // One sentence for a branch it lacks, a commit id, no such repository, one outside the network
    // and one the reader can't read, so it says nothing of which; and the engine isn't asked.
    for (const refused of [
      await across(forkId, "nothing-here"),
      await across(forkId, oid(9999)),
      await across(null, "main"),
      await across(forkId, "main", "upstreamer", {
        upstream: async () => "refused",
      }),
      await across(forkId, "main", "upstreamer", {
        upstream: async () => "unreadable",
      }),
    ]) {
      expect(refused.body).toMatchObject({ ok: false, status: 404 });
      expect(JSON.stringify(refused.body)).toContain("that you can read");
      expect(refused.compared).toEqual([]);
    }

    const asked: unknown[] = [];
    const reserved: number[] = [];
    let changedPaths: readonly string[] = ["README.md"];
    // The engine's merge: a fast-forward first; then, after both sides moved, a merge commit.
    let merged: {
      method: string;
      oid: string;
      pack?: object;
      conflicts?: string[];
    } = {
      method: "fast-forward",
      oid: ahead,
    };
    await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
      const ports = instance.portsOf();
      instance.ports = {
        ...ports,
        tenant: {
          ...ports.tenant,
          reserve: async (_t, body) => {
            reserved.push(body.repoId);
            return { ok: true, reservationId: "res-sync", warnings: [] };
          },
          settle: async () => {},
        },
        engine: {
          ...ports.engine,
          code: async <T>(_g: unknown, action: string, params: unknown) => {
            // The push hooks' inputs for the sync, when a hook could match (G-124).
            if (action === "push-hooks")
              return {
                ok: true as const,
                value: {
                  refs: [
                    {
                      ref: "refs/heads/main",
                      changes: [{ path: "README.md", status: "M", m: [0] }],
                    },
                  ],
                } as T,
              };
            // The paths dry run a non-admin's sync asks first: what the change touches.
            if (action === "mergeability")
              return {
                ok: true as const,
                value: {
                  paths: { paths: [...changedPaths], truncated: false },
                } as T,
              };
            const {
              key: _key,
              now: _now,
              ...rest
            } = params as Record<string, unknown>;
            asked.push({ action, params: rest });
            return {
              ok: true as const,
              value: {
                conflicts: [],
                conflictsTotal: 0,
                rewritten: [],
                ...merged,
              } as T,
            };
          },
        },
      };
      instance.context = undefined;
    });
    const sync = async (branch = "main"): Promise<Response> =>
      domain(forkId).fetch("https://repo/forks/merge-upstream", {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(user(OWNER, "upstreamer"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch }),
      });
    const synced = await sync();
    expect(synced.status).toBe(200);
    expect(await synced.json()).toEqual({
      mergeType: "fast-forward",
      branch: "main",
      parentId,
    });
    const identity = {
      name: "upstreamer",
      email: `${String(OWNER)}+upstreamer@noreply.${new URL(env.PUBLIC_ORIGIN).hostname}`,
    };
    expect(asked).toEqual([
      {
        action: "merge",
        params: {
          ours: oid(9999),
          theirs: ahead,
          method: "merge",
          fastForward: true,
          dryRun: false,
          message: "Merge branch 'main' of its parent repository into main",
          ...identity,
        },
      },
    ]);
    expect(reserved).toEqual([forkId]);
    const after = await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) => ({
        main: RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
        packs: PacksSql.select(state.storage.sql).map((p) => p.key),
        pushed: EventsSql.selectAfter(state.storage.sql, 0, 100)
          .filter((e) => e.type === "refs.pushed")
          .map((e) => [e.payload["ref"], e.payload["new"]]),
      }),
    );
    expect(after).toEqual({
      main: ahead,
      packs: [first, second, third],
      pushed: [["refs/heads/main", ahead]],
    });
    expect(await borrows(parentId)).toContain(`${third}@${String(forkId)}`);

    // A branch the parent made since the fork: the fork gets it at the parent's tip, with nothing
    // to merge and its packs listed here already. One neither has is refused.
    const branched = oid(0xa12);
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/newer", old: "0".repeat(40), new: branched }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      },
    );
    const created = await sync("newer");
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ mergeType: "fast-forward" });
    expect(asked).toHaveLength(1);
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          RefsSql.select(state.storage.sql, "refs/heads/newer")?.oid,
      ),
    ).toBe(branched);
    expect(await (await sync("newer")).json<object>()).toMatchObject({
      mergeType: "none",
    });
    expect((await sync("nowhere")).status).toBe(422);

    // Both moved: the fork's main has a commit of its own, the parent's another. The engine's
    // merge commit is the fork's main now, and its pack is the fork's own.
    const mine = oid(0xb22);
    const theirs = oid(0xc33);
    const joined = oid(0xd44);
    await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: ahead, new: mine }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      },
    );
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: ahead, new: theirs }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      },
    );
    merged = {
      method: "merge",
      oid: joined,
      pack: { key: "ignored", objects: 2, bytes: 300 },
    };
    // F4: a branch that requires linear history takes no merge commit, as a push of it wouldn't.
    const linearRule = (on: boolean) =>
      runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          on
            ? Rules.put(
                state.storage.sql,
                "refs/heads/main",
                { ...Protection.MIGRATED, reviews: null, linearHistory: true },
                null,
                Date.now(),
              )
            : Rules.remove(state.storage.sql, "refs/heads/main"),
      );
    await linearRule(true);
    const linear = await sync();
    expect(linear.status).toBe(409);
    expect(await linear.json()).toMatchObject({
      message:
        "protected: merge commits are not allowed (required_linear_history); rebase this branch onto its parent's instead",
    });
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
      ),
    ).toBe(mine);
    await linearRule(false);

    // #5: a writer limited to some folders brings in no change outside them, the hooks' file among
    // them: the paths dry run finds .githost/register.ts, and it's refused.
    const WRITER = 4310;
    await addAccount(env.directory, { id: WRITER, login: "writer" });
    await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
      const ports = instance.ports ?? instance.portsOf();
      instance.ports = {
        ...ports,
        tenant: {
          ...ports.tenant,
          role: async () => ({
            role: "write",
            inside: true,
            epoch: 1,
            refs: [],
            paths: [
              { accountId: WRITER, login: "writer", patterns: ["README.md"] },
            ],
            countsAs: null,
            cappedBy: null,
            grantVersion: null,
            grant: null,
            stopped: null,
            teams: [],
          }),
        },
      };
      instance.context = undefined;
    });
    // The public parent reads to anyone: its Tenant answers the writer no role of their own.
    await runInDurableObject(domain(parentId), (instance: RepoDomain) => {
      const ports = instance.ports ?? instance.portsOf();
      instance.ports = {
        ...ports,
        tenant: {
          ...ports.tenant,
          role: async () => ({
            role: null,
            inside: false,
            epoch: 1,
            refs: [],
            paths: [],
            countsAs: null,
            cappedBy: null,
            grantVersion: null,
            grant: null,
            stopped: null,
            teams: [],
          }),
        },
      };
      instance.context = undefined;
    });
    changedPaths = ["README.md", ".githost/register.ts"];
    const hooked = await domain(forkId).fetch(
      "https://repo/forks/merge-upstream",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(user(WRITER, "writer"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch: "main" }),
      },
    );
    expect(hooked.status).toBe(403);
    const why = await hooked.json<{ message: string }>();
    expect(why.message).toContain(".githost/register.ts");
    changedPaths = ["README.md"];

    // G-124: the push hooks judge the sync as a push of it by the caller. A refusal is a 422 with
    // the hooks' lines and the branch stays; the run is kept.
    let hookSays: { refuse: string; by: string } | null = {
      refuse: "no syncs on Fridays",
      by: "no-syncs",
    };
    await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
      const ports = instance.ports ?? instance.portsOf();
      instance.ports = {
        ...ports,
        hooks: {
          fetch: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              ran: true,
              ms: 2,
              result: [
                {
                  ref: "refs/heads/main",
                  verdict: hookSays,
                  runs: [
                    {
                      hook: "no-syncs",
                      outcome: hookSays === null ? "pass" : "refuse",
                      message: null,
                      ms: 1,
                    },
                  ],
                  logs: [],
                },
              ],
            }),
          }),
        },
      };
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no fork");
      PushHooksSql.writeRegistration(
        context.sql,
        {
          ref: "refs/heads/main",
          registration: {
            tree: oid(0xd1),
            bundle: oid(0xe1),
            permissions: null,
            hooks: [
              {
                module: "register.ts",
                name: "no-syncs",
                event: "pre-receive",
                ref: null,
                paths: ["**"],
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
          act: actOf(OWNER, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        Date.now(),
      );
    });
    const judged = await sync();
    expect(judged.status).toBe(422);
    expect(await judged.json<{ message: string }>()).toMatchObject({
      message: expect.stringContaining("no syncs on Fridays") as unknown,
    });
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
      ),
    ).toBe(mine);
    hookSays = null;

    const diverged = await sync();
    expect(diverged.status).toBe(200);
    expect(await diverged.json()).toEqual({
      mergeType: "merge",
      branch: "main",
      parentId,
    });
    const joinedState = await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) => ({
        main: RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
        own: PacksSql.select(state.storage.sql)
          .map((p) => p.key)
          .filter((k) => k.startsWith(`r${String(forkId)}/`)).length,
      }),
    );
    expect(joinedState).toEqual({ main: joined, own: 1 });

    // Conflicts: a 409, and the branch stays where it was.
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: theirs, new: oid(0xe55) }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      },
    );
    merged = { method: "merge", oid: oid(0xf66), conflicts: ["README.md"] };
    const conflicted = await sync();
    expect(conflicted.status).toBe(409);
    const kept = await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) =>
        RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
    );
    expect(kept).toBe(joined);

    // The parent's purge: it releases each page to the ledger and deletes only what no fork holds.
    const own = `r${String(parentId)}/p3.pack`;
    const deleted: string[] = [];
    await runInDurableObject(domain(parentId), async (instance: RepoDomain) => {
      const ports = instance.portsOf();
      instance.ports = {
        ...ports,
        engine: {
          ...ports.engine,
          // No code search segments or flights: the purge's first passes find none.
          listPacks: async (_repo, cursor, area) =>
            area !== undefined
              ? { objects: [], cursor: null }
              : cursor === null
                ? {
                    objects: [first, second, own].map((key) => ({
                      key,
                      uploaded: 0,
                      size: 1,
                    })),
                    cursor: null,
                  }
                : { objects: [], cursor: null },
          deletePacks: async (_repo, keys) => {
            deleted.push(...keys);
            return keys.length;
          },
        },
      };
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no parent");
      expect(await PacksActor.purgeStep(context, 0, Date.now())).toBe("done");
    });
    expect(deleted).toEqual([own]);

    // The fork's purge: its own prefix first, then what it borrowed, one owner's keys a step. The
    // parent released `first` and `second` already, so the fork's release is their last: they go,
    // under the parent's prefix. `third` the parent never released: it stays the parent's.
    const forkDeleted: string[] = [];
    const steps = await runInDurableObject(
      domain(forkId),
      async (instance: RepoDomain) => {
        const ports = instance.portsOf();
        instance.ports = {
          ...ports,
          engine: {
            ...ports.engine,
            listPacks: async (repo) => ({
              objects: [],
              cursor: null,
              ...(repo === `r${String(forkId)}` ? {} : { unexpected: repo }),
            }),
            deletePacks: async (repo, keys) => {
              forkDeleted.push(...keys.map((k) => `${repo}:${k}`));
              return keys.length;
            },
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no fork");
        // One it holds for a deleted head's pull, and lists nowhere.
        ForksSql.hold(context.sql, 77, ["r990305/h1.pack"]);
        const answers: (number | "done")[] = [];
        for (let i = 0; i < 5; i++) {
          const step = await PacksActor.purgeStep(context, 0, Date.now());
          answers.push(step);
          if (step === "done") break;
        }
        return {
          answers,
          left: PacksSql.select(context.sql).map((p) => p.key),
          held: ForksSql.selectHeld(context.sql, 10),
        };
      },
    );
    expect(steps.answers).toEqual([0, 0, 0, "done"]);
    expect(steps.held).toEqual([]);
    const parentPrefix = `r${String(parentId)}`;
    expect(forkDeleted).toEqual([
      `${parentPrefix}:${first}`,
      `${parentPrefix}:${second}`,
    ]);
    expect(steps.left.filter((k) => k.startsWith(parentPrefix + "/"))).toEqual(
      [],
    );
    expect(await borrows(parentId)).not.toContain(`${third}@${String(forkId)}`);
  });

  it("a fine-grained token creates a repository or a fork only with every repository and administration: write, as main", async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: OWNER, login: "upstreamer" });
    const full = await createClaim(user(OWNER, "upstreamer"));
    const made = await service("/repos", full, {
      owner: { id: OWNER },
      name: "fg-parent",
      visibility: "public",
    });
    expect(made.status).toBe(201);
    const parentId = (made.body as { repoId: number }).repoId;
    const withToken = (
      repos: readonly number[] | "all",
      scopes: Record<string, "read" | "write">,
    ): Principal => ({
      ...user(OWNER, "upstreamer"),
      token: {
        id: "t1",
        scopes,
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    const narrow = await createClaim(
      withToken([parentId], { contents: "read" }),
    );
    const noAdmin = await createClaim(withToken("all", { contents: "write" }));
    for (const claim of [narrow, noAdmin]) {
      const repo = await service("/repos", claim, {
        owner: { id: OWNER },
        name: "fg-new",
        visibility: "public",
      });
      expect(repo.status).toBe(403);
      expect(JSON.stringify(repo.body)).toMatch(/administration: write/);
      const fork = await service("/forks", claim, {
        parent: { id: parentId },
        owner: { id: OWNER },
        name: "fg-fork",
      });
      expect(fork.status).toBe(403);
    }
    const allAdmin = await createClaim(
      withToken("all", { administration: "write", contents: "read" }),
    );
    expect(
      (
        await service("/repos", allAdmin, {
          owner: { id: OWNER },
          name: "fg-made",
          visibility: "public",
        })
      ).status,
    ).toBe(201);
  });

  it("a token that leaves a public parent out lists its forks as a visitor does, and records no fork there", async () => {
    const PARENT = 4421;
    await addAccount(env.directory, { id: PARENT, login: "openly" });
    const claim = await createClaim(user(PARENT, "openly"));
    const made = await service("/repos", claim, {
      owner: { id: PARENT },
      name: "open",
      visibility: "public",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    const insert = (
      repoId: number,
      visibility: "public" | "private",
      madeBy: number = PARENT,
    ) =>
      runInDurableObject(domain(parentId), (_i, state: DurableObjectState) => {
        ForksSql.insertFork(
          state.storage.sql,
          {
            repoId,
            ownerId: PARENT,
            name: "fork-" + String(repoId),
            visibility,
            createdAt: repoId,
          },
          madeBy,
        );
      });
    await insert(990_001, "public");
    await insert(990_002, "private");
    const listed = async (p: Principal | null, q = ""): Promise<number[]> => {
      const res = await domain(parentId).fetch("https://repo/forks" + q, {
        headers:
          p === null
            ? {}
            : {
                Authorization:
                  "Bearer " +
                  (await testSeal({
                    iss: "auth",
                    key: TEST_KEYS.authPrivate,
                    sub: p,
                  })),
              },
      });
      expect(res.status).toBe(200);
      return (await res.json<Forks.List>()).forks.map((f) => f.repoId);
    };
    const narrow: Principal = {
      ...user(PARENT, "openly"),
      token: {
        id: "t-elsewhere",
        scopes: { contents: "read" },
        repos: [1],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    expect(await listed(user(PARENT, "openly"))).toEqual([990_002, 990_001]);
    expect(await listed(null)).toEqual([990_001]);
    // A numbered page counts the forks its reader sees.
    expect(await listed(user(PARENT, "openly"), "?per_page=1&skip=1")).toEqual([
      990_001,
    ]);
    expect(await listed(null, "?per_page=1&skip=1")).toEqual([]);
    expect(await listed(narrow)).toEqual([990_001]);
    const snapshot = await domain(parentId).fetch(
      "https://repo/forks/snapshot",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await createClaim(narrow)),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          fork: { repoId: 990_003, ownerId: PARENT, name: "third" },
          defaultBranchOnly: false,
        } satisfies Forks.SnapshotRequest),
      },
    );
    expect(snapshot.status, await snapshot.text()).toBe(403);
    expect(await listed(user(PARENT, "openly"))).toEqual([990_002, 990_001]);

    // An agent's fork is its person's: listed to the agent that made it and to its person, and not
    // to the person's other agents, whose grants may not reach it. listForks passes allows()'s
    // account, the agent's own id, as the viewer.
    const MAKER = 2 ** 40 + 4421;
    const OTHER = 2 ** 40 + 4422;
    await insert(990_004, "private", MAKER);
    const seenBy = (viewer: number): Promise<number[]> =>
      runInDurableObject(domain(parentId), (_i, state: DurableObjectState) =>
        ForksSql.selectForks(state.storage.sql, viewer, null, 10).forks.map(
          (f) => f.repoId,
        ),
      );
    expect(await seenBy(MAKER), "maker").toEqual([990_004, 990_001]);
    expect(await seenBy(OTHER), "other").toEqual([990_001]);
    expect(await listed(user(PARENT, "openly"))).toEqual([
      990_004, 990_002, 990_001,
    ]);
  });

  it("syncs a private fork by carrying what the parent's branch reaches, listing none of the parent's packs (G-fork-23)", async () => {
    const SYNCER = 4411;
    await addAccount(env.directory, { id: SYNCER, login: "syncer" });
    const who = user(SYNCER, "syncer");
    const claim = await createClaim(who);
    const made = await service("/repos", claim, {
      owner: { id: SYNCER },
      name: "closed",
      visibility: "private",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    await seed(parentId, 1, `r${String(parentId)}/p1.pack`);
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: SYNCER },
      name: "closed-fork",
    });
    expect(forked.status).toBe(202);
    const forkId = (forked.body as Forks.Created).repoId;
    const before = (await seen(forkId)).packs;
    // The parent moves on, with a pack holding its new main and, say, an unmerged branch's objects.
    const ahead = oid(0xa21);
    const later = `r${String(parentId)}/p2.pack`;
    await runInDurableObject(
      domain(parentId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: oid(9999), new: ahead }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/newer", old: "0".repeat(40), new: oid(0xa22) },
            {
              name: "refs/heads/off-old",
              old: "0".repeat(40),
              new: oid(0xa23),
            },
            {
              name: "refs/heads/off-tip",
              old: "0".repeat(40),
              new: oid(0xa24),
            },
          ],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
        addPack(state.storage.sql, later);
      },
    );
    const asked: unknown[] = [];
    const adopted: unknown[] = [];
    // The parent's packs, read as they stood, may no longer hold its tip: the engine says so.
    let headMissing = false;
    await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
      const ports = instance.portsOf();
      instance.ports = {
        ...ports,
        tenant: {
          ...ports.tenant,
          reserve: async () => ({
            ok: true,
            reservationId: "res-closed",
            warnings: [],
          }),
          settle: async () => {},
        },
        engine: {
          ...ports.engine,
          adopt: async ({ source, from, head, have, key }) => {
            adopted.push({ source, from, head, have });
            return {
              key,
              objects: headMissing ? 0 : 2,
              bytes: headMissing ? 0 : 200,
              duplicates: 0,
              commits: headMissing ? [] : [...head],
              fastForward: true,
              forgotten: [],
              tooLarge: false,
              headMissing,
            };
          },
          code: async <T>(_g: unknown, action: string, params: unknown) => {
            const { carry, theirs } = params as Record<string, unknown>;
            asked.push({ action, carry, theirs });
            // A sync of the default branch: the push hooks ask what it changes, .githost/ or not.
            if (action === "push-hooks")
              return {
                ok: true as const,
                value: { refs: [{ ref: "refs/heads/main", changes: [] }] } as T,
              };
            // A path-limited writer's new branch: what it changes, and where it leaves main.
            if (action === "mergeability")
              return {
                ok: true as const,
                value: {
                  paths: { paths: ["src/a.ts"], truncated: false },
                } as T,
              };
            if (action === "compare")
              return {
                ok: true as const,
                value: {
                  mergeBase:
                    (params as { head: string }).head === oid(0xa23)
                      ? oid(0xa20)
                      : ahead,
                } as T,
              };
            // The carrying fast-forward stores what the fork lacks in its own pack.
            return {
              ok: true as const,
              value: {
                method: "fast-forward",
                oid: ahead,
                pack: { objects: 3, bytes: 300 },
                conflicts: [],
                conflictsTotal: 0,
                rewritten: [],
              } as T,
            };
          },
        },
      };
      instance.context = undefined;
    });
    const synced = await domain(forkId).fetch(
      "https://repo/forks/merge-upstream",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(who)),
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch: "main" }),
      },
    );
    expect(synced.status).toBe(200);
    expect(asked).toEqual([
      { action: "merge", carry: true, theirs: ahead },
      { action: "push-hooks", carry: undefined, theirs: undefined },
    ]);
    const after = await seen(forkId);
    // None of the parent's packs is listed: only the merge's own pack is new.
    expect(after.packs).not.toContain(later);
    expect(after.packs.filter((k) => !before.includes(k))).toHaveLength(1);
    expect(await borrows(parentId)).not.toContain(`${later}@${String(forkId)}`);
    const main = await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) =>
        RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
    );
    expect(main).toBe(ahead);

    // A branch the fork lacks: what it reaches beyond the fork's main is stored here, and again
    // none of the parent's packs is listed.
    const created = await domain(forkId).fetch(
      "https://repo/forks/merge-upstream",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(who)),
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch: "newer" }),
      },
    );
    expect(created.status, await created.clone().text()).toBe(200);
    expect(adopted).toEqual([
      {
        source: `r${String(parentId)}`,
        from: [`r${String(parentId)}/p1.pack`, later],
        head: [oid(0xa22)],
        have: [ahead],
      },
    ]);
    const withNewer = await seen(forkId);
    expect(withNewer.packs).not.toContain(later);
    expect(withNewer.packs).toHaveLength(after.packs.length + 1);
    expect(withNewer.refs).toBe(after.refs + 1);

    // Someone held to src/: a new branch counts from where it leaves main, as their push of it
    // would, and only when that commit was accepted here. One that leaves main's history further
    // back may bring what they couldn't change, unseen from there.
    const limited: Principal = {
      ...who,
      token: {
        id: "t-src",
        scopes: { contents: "write" },
        repos: "all",
        refs: null,
        paths: ["src/"],
        expiresAt: null,
        agentsOrg: null,
      },
    };
    const syncAs = async (branch: string): Promise<Response> =>
      domain(forkId).fetch("https://repo/forks/merge-upstream", {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(limited)),
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch }),
      });
    const behind = await syncAs("off-old");
    expect(behind.status, await behind.clone().text()).toBe(403);
    expect(await behind.json<{ message: string }>()).toMatchObject({
      message: expect.stringContaining("never a branch's tip here") as unknown,
    });
    headMissing = true;
    const lost = await syncAs("off-tip");
    expect(lost.status, await lost.clone().text()).toBe(409);
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          RefsSql.select(state.storage.sql, "refs/heads/off-tip")?.oid,
      ),
    ).toBeUndefined();
    headMissing = false;
    const fromTip = await syncAs("off-tip");
    expect(fromTip.status, await fromTip.clone().text()).toBe(200);
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) => ({
          old: RefsSql.select(state.storage.sql, "refs/heads/off-old")?.oid,
          tip: RefsSql.select(state.storage.sql, "refs/heads/off-tip")?.oid,
        }),
      ),
    ).toEqual({ old: undefined, tip: oid(0xa24) });
  });

  it("takes the lender's counts only while it lists nothing the lender doesn't", async () => {
    const { whole, repacked, pushed } = await withCollab(({ context }) => {
      const { sql } = context;
      const pack = (key: string, duplicates = 0) => ({
        key,
        objects: 10,
        bytes: 1000,
        duplicates,
        stray: false,
      });
      const marks = (): Record<string, number> =>
        Object.fromEntries(
          PacksSql.select(sql).map((p) => [p.key, p.duplicates]),
        );
      const clear = (): void => {
        for (const p of PacksSql.select(sql)) PacksSql.deletePack(sql, p.key);
      };
      clear();
      // A new fork: every pack of the parent's, its counts as the parent has them.
      ForksOps.addPacks(sql, [pack("r1/a"), pack("r1/b", 2), pack("r1/c")], 1);
      const whole = marks();
      // The parent merged a, b and c into d, then was pushed e: d holds all the fork lists already.
      ForksOps.addPacks(sql, [pack("r1/d"), pack("r1/e")], 2);
      const repacked = marks();
      // The fork's own push, which the parent's count of b never saw.
      clear();
      ForksOps.addPacks(sql, [pack("r1/a")], 1);
      listPack(
        sql,
        {
          ...pack("r2/own"),
          agent: "x",
          cut: null,
          merged: null,
          stray: undefined,
        },
        2,
      );
      ForksOps.addPacks(sql, [pack("r1/a"), pack("r1/b")], 3);
      return Promise.resolve({ whole, repacked, pushed: marks() });
    });
    expect(whole).toEqual({ "r1/a": 0, "r1/b": 2, "r1/c": 0 });
    expect(repacked).toEqual({ ...whole, "r1/d": 1, "r1/e": 1 });
    expect(pushed).toEqual({ "r1/a": 0, "r2/own": 0, "r1/b": 1 });
  });

  it("makes a fork with its parent's visibility, which it keeps, and lends nothing to a wider audience", async () => {
    await addAccount(env.directory, { id: 4302, login: "quiet" });
    const who = user(4302, "quiet");
    const claim = await createClaim(who);
    const made = await service("/repos", claim, {
      owner: { id: 4302 },
      name: "hidden",
      visibility: "private",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    // A visibility in the body is no part of GitHub's fork request, and is ignored.
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: 4302 },
      name: "hidden-fork",
      visibility: "public",
    });
    expect(forked.status).toBe(202);
    const forkId = (forked.body as Forks.Created).repoId;
    const visibility = await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) =>
        RepoSql.select(state.storage.sql)?.visibility,
    );
    expect(visibility).toBe("private");

    // The fork keeps it: it shows its parent's packs to whoever can read it.
    const edit = await domain(forkId).fetch("https://repo/", {
      method: "PATCH",
      headers: {
        Authorization: "Bearer " + (await seal(who)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ visibility: "public" }),
    });
    expect(edit.status).toBe(422);
    expect(await edit.json()).toMatchObject({
      message: "visibility: a fork's visibility can't be changed",
    });

    // A loan to a more widely read repository is refused, whichever way the network changed.
    const refused = await runInDurableObject(
      domain(forkId),
      async (instance: RepoDomain) => {
        const context = instance.context;
        if (context === undefined) throw new Error("the fork isn't live");
        try {
          await ForksOps.lend(
            { context, claims: undefined, iss: undefined },
            {
              base: parentId,
              networkId: parentId,
              visibility: "public",
              track: null,
              ref: null,
              reader: actOf(OWNER),
              caller: null,
            },
          );
          return null;
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      },
    );
    expect(refused).toBe(
      "visibility: this private repository's objects can't be lent to a public one",
    );

    // A collaborator reads the private parent while their grant stands: the parent lends to their
    // fork, and answers them as a reader; once removed, neither (merge-upstream, a pull's head).
    const COLLABORATOR = 4399;
    const STAYING = 4398;
    // An agent that opened a pull, its home now at grant version 3.
    const HELPER = 4397;
    const granted = new Set([COLLABORATOR, STAYING, HELPER]);
    const asParent = async <T>(
      run: (access: Repo.ContextAccess) => Promise<T>,
    ): Promise<T | string> =>
      runInDurableObject(domain(parentId), async (instance: RepoDomain) => {
        const real = instance.portsOf();
        instance.ports = {
          ...real,
          tenant: {
            ...tenant,
            role: async (_t, q) => ({
              role: granted.has(q.accountId) ? "write" : null,
              inside: granted.has(q.accountId),
              epoch: 1,
              refs: [],
              paths: [],
              countsAs: null,
              cappedBy: null,
              grantVersion: q.accountId === HELPER ? 3 : null,
              grant: null,
              stopped: null,
              teams: [],
            }),
            roles: async (_t, body) => ({
              roles: body.accounts
                .filter((a) => granted.has(a))
                .map((accountId) => ({
                  repoId: parentId,
                  accountId,
                  role: "write" as const,
                })),
            }),
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("the parent isn't live");
        try {
          return await run({ context, claims: undefined, iss: undefined });
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        } finally {
          instance.ports = real;
          instance.context = undefined;
        }
      });
    const loan =
      (
        reader: number,
        caller: Principal | null = null,
        by: Acts.Def = actOf(reader),
      ) =>
      (access: Repo.ContextAccess) =>
        ForksOps.lend(access, {
          base: forkId,
          networkId: parentId,
          visibility: "private",
          track: null,
          ref: "main",
          reader: by,
          caller,
        }).then((l) => l.keys.length >= 0);
    // G-fork-18: read as the caller, with the claims it presented: a fine-grained token scoped to
    // the fork alone doesn't read the parent, though the account does.
    const withToken = (repos: readonly number[] | "all"): Principal => ({
      kind: "user",
      id: STAYING,
      login: "staying",
      owner: null,
      chain: [],
      token: {
        id: "t-fork",
        scopes: { contents: "read" },
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    });
    const readers = (access: Repo.ContextAccess) =>
      ForksOps.readersOf(access.context, [
        { accountId: COLLABORATOR, ownerId: null },
        { accountId: 4302, ownerId: null },
      ]).then((a) => a.readers);
    // (can() keeps a Tenant's answer a minute, so each loan here is its reader's first.)
    expect(await asParent(loan(STAYING))).toBe(true);
    expect(await asParent(loan(STAYING, withToken([forkId])))).toBe(
      "the reader can't read this repository",
    );
    expect(await asParent(loan(STAYING, withToken([forkId, parentId])))).toBe(
      true,
    );
    // An agent's, read later: as it stands now, within the credential it opened the pull with.
    const byHelper = (scopes: Acts.Credential["scopes"]) => {
      const opened = actOf(HELPER, STAYING);
      return asParent(
        loan(HELPER, null, {
          ...opened,
          credential: { ...opened.credential, scopes },
        }),
      );
    };
    expect(await byHelper(null)).toBe(true);
    expect(await byHelper({ contents: "read" })).toBe(true);
    expect(await byHelper({ issues: "read" })).toBe(
      "the reader can't read this repository",
    );
    expect(await asParent(readers)).toEqual([COLLABORATOR, 4302]);
    granted.delete(COLLABORATOR);
    expect(await asParent(loan(COLLABORATOR))).toBe(
      "the reader can't read this repository",
    );
    expect(await asParent(readers)).toEqual([4302]);
    // The owner reads it whatever the Tenant answers.
    expect(await asParent(loan(4302))).toBe(true);

    // F3: the parent copies its refs to no fork more widely read than it is now.
    expect(
      await asParent(
        async ({ context }) =>
          ForksOps.refsPage(context, forkId, "", "private").refs.length >= 0,
      ),
    ).toBe(true);
    expect(
      await asParent(async ({ context }) =>
        ForksOps.refsPage(context, forkId, "", "public"),
      ),
    ).toBe("this private repository's refs can't be copied to a public fork");

    // F2: a head's deletion lends its packs to no base it heads a pull in: it names them, for the
    // base to borrow and adopt only what its pulls' heads reach.
    const told: unknown[] = [];
    await runInDurableObject(domain(forkId), async (instance: RepoDomain) => {
      const real = instance.portsOf();
      instance.ports = {
        ...real,
        forks: {
          ...real.forks,
          headGone: async (base, { head, live, seq, packs }) => {
            told.push({ base, head, keys: packs.map((p) => p.key), live, seq });
            return { marked: 1, more: false };
          },
          borrow: async (_n, holder, keys) => {
            told.push({ borrow: holder, keys });
          },
        },
      };
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("the fork isn't live");
      context.storage.transactionSync(() => {
        ForksSql.trackOutgoing(context.sql, "refs/heads/main", parentId);
        addPack(context.sql, `r${String(forkId)}/private.pack`);
      });
      expect(PacksSql.select(context.sql).length).toBeGreaterThan(0);
      // Restored since: a telling that it was deleted says nothing.
      await ForksOps.headGoneStep(context, {
        type: "forks/head-gone",
        cursor: 0,
        seq: 6,
      });
      expect(told).toEqual([]);
      context.entity = { ...context.entity, state: "deleted" };
      await ForksOps.headGoneStep(context, {
        type: "forks/head-gone",
        cursor: 0,
        seq: 7,
      });
      instance.ports = real;
      instance.context = undefined;
    });
    const kept = `r${String(forkId)}/private.pack`;
    expect(told).toEqual([
      { base: parentId, head: forkId, keys: [kept], live: false, seq: 7 },
    ]);
  });

  it("the ledger keeps a borrowed pack past its owner's release, and gives it up with the last borrow", async () => {
    const forks = portsFromEnv(env).forks;
    const net = 777;
    const owned = "r777/a.pack";
    const alone = "r777/b.pack";
    await forks.borrow(net, 778, [owned]);
    await forks.borrow(net, 779, [owned]);
    // The owner's release: its unborrowed pack goes, its borrowed one stays.
    expect(await forks.release(net, 777, [owned, alone])).toEqual([alone]);
    expect(await forks.release(net, 778, [owned])).toEqual([]);
    // The last borrow of an orphan: now no one holds it.
    expect(await forks.release(net, 779, [owned])).toEqual([owned]);
    // Again, as after a delete that failed: the same answer, or the pack would stay for good.
    expect(await forks.release(net, 779, [owned])).toEqual([owned]);
    // And after a borrow taken back late.
    await forks.borrow(net, 778, [owned]);
    expect(await forks.release(net, 779, [owned])).toEqual([]);
    expect(await forks.release(net, 778, [owned])).toEqual([owned]);
    // A borrow its owner never released stays the owner's to delete.
    await forks.borrow(net, 778, ["r777/c.pack"]);
    expect(await forks.release(net, 778, ["r777/c.pack"])).toEqual([]);
  });
  it("a pull from a fork reads under a grant that borrows the head's packs; one from outside the network is refused", async () => {
    await addAccount(env.directory, { id: 4303, login: "lender" });
    const who = user(4303, "lender");
    const claim = await createClaim(who);
    const make = async (name: string): Promise<number> => {
      const made = await service("/repos", claim, {
        owner: { id: 4303 },
        name,
        visibility: "public",
      });
      expect(made.status).toBe(201);
      return (made.body as { repoId: number }).repoId;
    };
    const parentId = await make("lent");
    const parentPack = `r${String(parentId)}/p1.pack`;
    await seed(parentId, 2, parentPack);
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: 4303 },
      name: "lent-fork",
    });
    expect(forked.status).toBe(202);
    const forkId = (forked.body as Forks.Created).repoId;
    // The fork's own push: a branch and its pack under the fork's prefix.
    const forkPack = `r${String(forkId)}/f1.pack`;
    const feature = oid(0xfeed);
    await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/feature", old: ZERO_OID, new: feature }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
        addPack(state.storage.sql, forkPack);
      },
    );

    const headers = {
      authorization: "Bearer " + (await seal(who)),
      "content-type": "application/json",
    };
    const open = (head: number): Promise<Response> =>
      domain(parentId).fetch("https://repo/pulls", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "From the fork",
          head: { ref: "feature", repoId: head, oid: feature },
          base: { ref: "main", repoId: parentId },
        }),
      });
    // The head's branch as the fork has it (main's check): none there is 422, an oid it has moved
    // off is 409.
    const askedHead = (ref: string, at: string): Promise<Response> =>
      domain(parentId).fetch("https://repo/pulls", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "From the fork",
          head: { ref, repoId: forkId, oid: at },
          base: { ref: "main", repoId: parentId },
        }),
      });
    expect((await askedHead("nowhere", feature)).status).toBe(422);
    expect((await askedHead("feature", oid(0xdead))).status).toBe(409);
    const opened = await open(forkId);
    expect(opened.status).toBe(201);
    const number = (await opened.json<{ number: number }>()).number;

    // The pull's reads borrow the head's live keys, after the base's own.
    const keys = await runInDurableObject(
      domain(parentId),
      async (instance: RepoDomain) => {
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        const plain = await codeGrant(context, null);
        const forPull = await codeGrant(context, null, "code", number);
        return { plain: plain.scope.keys, forPull: forPull.scope.keys };
      },
    );
    expect(keys.plain).toEqual([parentPack]);
    expect(keys.forPull).toEqual([parentPack, forkPack]);

    // The fork's push to the branch moves the pull on the base: the head told it.
    expect(
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) =>
          ForksSql.selectOutgoing(state.storage.sql, "feature", 0, 10),
      ),
    ).toEqual([parentId]);
    const pushed = oid(0xbeef);
    const lead = 2 ** 40 + 4303;
    await runInDurableObject(domain(forkId), (instance: RepoDomain) => {
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no fork");
      context.storage.transactionSync(() =>
        RefsOps.apply(
          { context, claims: undefined, iss: undefined },
          [
            {
              name: "refs/heads/feature",
              old: feature,
              new: pushed,
              forced: false,
            },
          ],
          // An agent that the owner's agent `lead` made, with no role of its own in either.
          {
            act: actOf(lead + 1, 4303, { chain: [lead, 4303] }),
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        ),
      );
    });
    // The fork's queue holds the step (its other messages need an engine): run it alone.
    await runInDurableObject(domain(forkId), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("no fork");
      const [row] = context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'forks/sync-outgoing'",
        )
        .toArray();
      if (row === undefined) throw new Error("no synchronize queued");
      await ForksOps.syncOutgoingStep(
        context,
        JSON.parse(row.payload) as ForksOps.SyncOutgoingMessage,
      );
    });
    // The base follows it in its own step, for the pulls whose authors still read the head: here
    // its owner, who does. `readers`: what the head answers who read it (null: ask the head).
    const follow = async (
      readers: readonly number[] | null,
    ): Promise<string | undefined> =>
      runInDurableObject(domain(parentId), async (instance: RepoDomain) => {
        const real = instance.portsOf();
        instance.ports =
          readers === null
            ? real
            : {
                ...real,
                forks: {
                  ...real.forks,
                  // Who reads it, as given; the branch's tip, as the head answers it.
                  readers: async (head, asked, branch) => {
                    const a = await real.forks.readers(head, asked, branch);
                    return a === "gone" ? a : { ...a, readers };
                  },
                },
              };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        const rows = context.sql
          .exec<{ id: number; payload: string }>(
            "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'forks/follow'",
          )
          .toArray();
        for (const r of rows) {
          await ForksOps.followStep(
            context,
            JSON.parse(r.payload) as ForksOps.FollowMessage,
            Date.now(),
          );
          context.sql.exec("DELETE FROM actor_queue WHERE messageId = ?", r.id);
        }
        instance.ports = real;
        instance.context = undefined;
        return PullsSql.selectRow(context.sql, number)?.headOid;
      });
    // Whom its pusher counts as, the base's own Tenant says.
    const tenantMade = await env.TenantDomain.getByName("t4303").fetch(
      "https://tenant.local/",
      {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: { kind: "service", purpose: "construct", anonymous: true },
            })),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tenantId: 4303,
          kind: "User",
          firstOwner: null,
        }),
      },
    );
    expect(tenantMade.status).toBeLessThan(300);
    expect(await follow(null)).toBe(pushed);
    // A required review there counts the push as its maker's, as it would one made to the base.
    expect(
      await runInDurableObject(
        domain(parentId),
        (_: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const row = PullsSql.selectRow(sql, number);
          return PullsSql.selectPusher(sql, number, row?.revision ?? 0);
        },
      ),
    ).toMatchObject({ accountId: lead + 1, countsAs: { accountId: lead } });
    // So where the last pusher can't approve, neither can another agent of that maker; somebody
    // else can.
    const approvedBy = (by: number, roleFrom: Acts.RoleFrom | null) =>
      runInDurableObject(domain(parentId), (instance: RepoDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        const { sql } = context;
        const row = PullsSql.selectRow(sql, number);
        const migrated = Protection.MIGRATED.reviews;
        if (row === undefined || migrated === null) throw new Error("no pull");
        Rules.put(
          sql,
          "refs/heads/main",
          {
            ...Protection.MIGRATED,
            reviews: { ...migrated, count: 1, lastPush: true },
          },
          null,
          Date.now(),
        );
        PullsSql.insertReview(sql, {
          reviewId: 9000,
          number,
          author: { accountId: by, ownerId: null },
          authorRelation: "collaborator",
          state: "APPROVED",
          body: "",
          revision: row.revision,
          commitOid: pushed,
          teams: [],
          act: actOf(by, null, { roleFrom }),
          delegatedBy: [],
          at: Date.now(),
          reach: null,
        });
        const { approvals } = MergeOps.gate(
          { context, claims: undefined, iss: undefined },
          { acting: null, bypass: false },
          number,
        );
        sql.exec("DELETE FROM reviews WHERE review_id = 9000");
        Rules.remove(sql, "refs/heads/main");
        return approvals.length;
      });
    expect(await approvedBy(lead + 2, { accountId: lead, login: "lead" })).toBe(
      0,
    );
    expect(await approvedBy(4399, null)).toBe(1);

    // The author can't read the head any longer (hardening M1): its next push moves nothing here.
    const later = oid(0xbeef2);
    await runInDurableObject(domain(forkId), async (instance: RepoDomain) => {
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no fork");
      context.storage.transactionSync(() =>
        RefsOps.apply(
          { context, claims: undefined, iss: undefined },
          [
            {
              name: "refs/heads/feature",
              old: pushed,
              new: later,
              forced: false,
            },
          ],
          {
            act: actOf(4303),
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        ),
      );
      const [row] = context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'forks/sync-outgoing' ORDER BY messageId DESC",
        )
        .toArray();
      if (row === undefined) throw new Error("no synchronize queued");
      await ForksOps.syncOutgoingStep(
        context,
        JSON.parse(row.payload) as ForksOps.SyncOutgoingMessage,
      );
    });
    expect(await follow([])).toBe(pushed);

    // A step for an older push, run after the branch moved past it (a retry, or out of order),
    // moves nothing, though the author reads the head: main's syncForkPulls skipped it too.
    await runInDurableObject(domain(parentId), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("no parent");
      QueueSql.enqueue<ForksOps.FollowMessage>(
        context.sql,
        {
          type: "forks/follow",
          head: forkId,
          ref: "feature",
          before: pushed,
          after: feature,
          forced: true,
          act: Acts.NOBODY,
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    });
    expect(await follow(null)).toBe(pushed);

    // A head outside the network.
    const strangerId = await make("unrelated");
    expect((await open(strangerId)).status).toBe(422);

    // The fork's deletion tells the base: its pull shows the head as deleted, and the base lists none
    // of the fork's packs, public as it is: it stores what the head reaches next (forks/adopt).
    const removed = await domain(forkId).fetch("https://repo/", {
      method: "DELETE",
      headers: { authorization: "Bearer " + (await seal(who)) },
    });
    expect(removed.status).toBe(204);
    await runInDurableObject(domain(forkId), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("no fork");
      const [row] = context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'forks/head-gone'",
        )
        .toArray();
      if (row === undefined) throw new Error("no head-gone queued");
      await ForksOps.headGoneStep(
        context,
        JSON.parse(row.payload) as ForksOps.HeadGoneMessage,
      );
    });
    const gone = await runInDurableObject(
      domain(parentId),
      async (instance: RepoDomain) => {
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        return {
          goneAt: PullsSql.selectRow(context.sql, number)?.headGoneAt ?? null,
          advertised: advertisesPull(context.sql, parentId, number),
          keys: (await codeGrant(context, null, "code", number)).scope.keys,
          adopting: context.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'forks/adopt'")
            .toArray().length,
          deletedBy: context.sql
            .exec<{ actor: number | null }>(
              "SELECT actor_id AS actor FROM issue_events WHERE number = ? AND json_extract(data, '$.event') = 'head_ref_deleted'",
              number,
            )
            .toArray(),
        };
      },
    );
    expect(gone.goneAt).not.toBeNull();
    // Nothing of it is stored here yet, so refs/pull/<n>/head isn't said: git would be told of a
    // commit this repository can't serve.
    expect(gone.advertised).toBe(false);
    expect(gone.adopting).toBe(1);
    // The timeline's head_ref_deleted names who deleted the fork (githost#18).
    expect(gone.deletedBy).toEqual([{ actor: 4303 }]);
    expect(gone.keys).toEqual([parentPack]);
  });

  it("counts a repository's public forks: one made adds, its deletion told to the parent takes it off, restored it's back", async () => {
    await addAccount(env.directory, { id: 4305, login: "counter" });
    const claim = await createClaim(user(4305, "counter"));
    const made = await service("/repos", claim, {
      owner: { id: 4305 },
      name: "counted",
      visibility: "public",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    await seed(parentId, 1, `r${String(parentId)}/c1.pack`);
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: 4305 },
      name: "counted-fork",
    });
    const forkId = (forked.body as Forks.Created).repoId;
    const count = async (): Promise<number> =>
      await runInDurableObject(
        domain(parentId),
        (_: RepoDomain, state: DurableObjectState) =>
          ForksSql.selectForkCount(state.storage.sql),
      );
    expect(await count()).toBe(1);

    // Deleted, with no pulls anywhere: the walk tells the parent alone, as its parent.
    const told: unknown[] = [];
    await runInDurableObject(domain(forkId), async (instance: RepoDomain) => {
      const real = instance.portsOf();
      instance.ports = {
        ...real,
        forks: {
          ...real.forks,
          headGone: async (base, t) => {
            told.push({
              base,
              live: t.live,
              packs: t.packs.length,
              pulls: t.pulls,
            });
            return { marked: 0, more: false };
          },
        },
      };
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("the fork isn't live");
      context.entity = { ...context.entity, state: "deleted" };
      await ForksOps.headGoneStep(context, {
        type: "forks/head-gone",
        cursor: 0,
        seq: 3,
      });
      instance.ports = real;
      instance.context = undefined;
    });
    expect(told).toEqual([
      { base: parentId, live: false, packs: 0, pulls: false },
    ]);

    // The parent hears it: the row is gone from the count, once, and a late telling changes nothing.
    const hear = async (live: boolean, seq: number) =>
      await runInDurableObject(domain(parentId), (instance: RepoDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        return ForksOps.headGone(
          { context, claims: undefined, iss: undefined },
          { head: forkId, live, seq, packs: [], by: null, pulls: false },
          Date.now(),
        );
      });
    expect(await hear(false, 3)).toEqual({ marked: 0, more: false });
    expect(await count()).toBe(0);
    expect(await hear(false, 3)).toEqual({ marked: 0, more: false });
    expect(await count()).toBe(0);
    expect(await hear(true, 2)).toEqual({ marked: 0, more: false });
    expect(await count()).toBe(0);
    // Restored: back.
    await hear(true, 4);
    expect(await count()).toBe(1);
  });

  it("recounts once: a fork deleted before its parent was told leaves the count; a reader's own private fork is counted for them", async () => {
    await addAccount(env.directory, { id: 4306, login: "recounter" });
    const claim = await createClaim(user(4306, "recounter"));
    const made = await service("/repos", claim, {
      owner: { id: 4306 },
      name: "recounted",
      visibility: "public",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    await seed(parentId, 1, `r${String(parentId)}/r1.pack`);
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: 4306 },
      name: "recounted-fork",
    });
    const forkId = (forked.body as Forks.Created).repoId;
    const asked: number[][] = [];
    const counted = await runInDurableObject(
      domain(parentId),
      async (instance: RepoDomain) => {
        const real = instance.portsOf();
        instance.ports = {
          ...real,
          directory: {
            ...real.directory,
            liveRepos: async (ids) => {
              asked.push([...ids]);
              // The deleted one and the new one aren't in the directory: only the old one is marked.
              return new Set(
                ids.filter((id) => id !== 990601 && id !== 990602),
              );
            },
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no parent");
        const { sql } = context;
        const old = Date.now() - 2 * 60 * 60 * 1000;
        context.storage.transactionSync(() => {
          // A fork deleted before the count was kept, and one made a moment ago, not in the directory yet.
          ForksSql.insertFork(
            sql,
            {
              repoId: 990601,
              ownerId: 4306,
              name: "gone",
              visibility: "public",
              createdAt: old,
            },
            4306,
          );
          ForksSql.insertFork(
            sql,
            {
              repoId: 990602,
              ownerId: 4306,
              name: "new",
              visibility: "public",
              createdAt: Date.now(),
            },
            4306,
          );
          // Another's private fork, and the reader's own.
          ForksSql.insertFork(
            sql,
            {
              repoId: 990603,
              ownerId: 9999,
              name: "theirs",
              visibility: "private",
              createdAt: old,
            },
            9999,
          );
          ForksSql.insertFork(
            sql,
            {
              repoId: 990604,
              ownerId: 9998,
              name: "made",
              visibility: "private",
              createdAt: old,
            },
            4306,
          );
        });
        const before = ForksSql.selectForkCount(sql);
        await ForksOps.recountStep(
          context,
          { type: "forks/recount", after: 0 },
          Date.now(),
        );
        const out = {
          before,
          after: ForksSql.selectForkCount(sql),
          own: ForksSql.selectOwnForkCount(sql, 4306),
          other: ForksSql.selectOwnForkCount(sql, 1234),
        };
        instance.ports = real;
        instance.context = undefined;
        return out;
      },
    );
    expect(asked).toEqual([
      [forkId, 990601, 990602, 990603, 990604].sort((a, b) => a - b),
    ]);
    // 3 public: the real fork, the deleted one and the new one; the deleted one leaves. The reader
    // made one private fork, which is theirs to count; another reader has none.
    expect(counted).toEqual({ before: 3, after: 2, own: 1, other: 0 });
  });

  it("adopts a deleted head's pulls: only what each head reaches, then gives its packs back", async () => {
    await addAccount(env.directory, { id: 4304, login: "adopter" });
    const who = user(4304, "adopter");
    const claim = await createClaim(who);
    const made = await service("/repos", claim, {
      owner: { id: 4304 },
      name: "adopting",
      visibility: "public",
    });
    const parentId = (made.body as { repoId: number }).repoId;
    const parentPack = `r${String(parentId)}/p1.pack`;
    await seed(parentId, 2, parentPack);
    const forked = await service("/forks", claim, {
      parent: { id: parentId },
      owner: { id: 4304 },
      name: "adopting-fork",
    });
    const forkId = (forked.body as Forks.Created).repoId;
    const forkPack = `r${String(forkId)}/f1.pack`;
    // A fork of a fork: it lists a pack of the repository between.
    const betweenPack = "r990304/b1.pack";
    // One the base borrows too and lists, and one another deleted head's pull still needs.
    const sharedPack = "r990304/b0.pack";
    const heldPack = "r990304/b2.pack";
    // And one a merge-upstream comes to list while the release is at the ledger.
    const racedPack = "r990304/b3.pack";
    const feature = oid(0xfade);
    await runInDurableObject(
      domain(forkId),
      (_: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/feature", old: ZERO_OID, new: feature }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
        addPack(state.storage.sql, forkPack);
      },
    );
    const opened = await domain(parentId).fetch("https://repo/pulls", {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await seal(who)),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "From the fork",
        head: { ref: "feature", repoId: forkId, oid: feature },
        base: { ref: "main", repoId: parentId },
      }),
    });
    expect(opened.status).toBe(201);
    const number = (await opened.json<{ number: number }>()).number;

    // The head was private when deleted: the base marks the pull and lists nothing of it.
    const adopted: unknown[] = [];
    const released: unknown[] = [];
    const borrowed: unknown[] = [];
    let late = (): void => {};
    const listed = await runInDurableObject(
      domain(parentId),
      async (instance: RepoDomain) => {
        const real = instance.portsOf();
        instance.ports = {
          ...real,
          tenant,
          engine: {
            ...real.engine,
            adopt: async (req) => {
              adopted.push({
                source: req.source,
                from: req.from,
                head: req.head,
                have: req.have,
                keys: req.scope.keys,
              });
              return {
                key: req.key,
                objects: 3,
                bytes: 120,
                duplicates: 0,
                commits: [feature],
                fastForward: true,
                tooLarge: false,
                headMissing: false,
                forgotten: [],
              };
            },
            deletePacks: async (repo, keys) => {
              released.push({ deleted: repo, keys });
              return keys.length;
            },
          },
          forks: {
            ...real.forks,
            borrow: async (_n, holder, keys) => {
              borrowed.push({ holder, keys });
            },
            release: async (_n, holder, keys) => {
              released.push({ holder, keys });
              // A merge-upstream lists one while the ledger answers.
              if (keys.includes(racedPack)) late();
              return keys;
            },
          },
        };
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no base");
        addPack(context.sql, sharedPack);
        ForksSql.hold(context.sql, 77, [heldPack]);
        late = () => addPack(context.sql, racedPack);
        const access = { context, claims: undefined, iss: undefined };
        expect(
          ForksOps.headGone(
            access,
            {
              head: forkId,
              live: false,
              seq: 1,
              packs: [
                forkPack,
                sharedPack,
                betweenPack,
                heldPack,
                racedPack,
              ].map((key) => ({
                key,
                objects: 1,
                bytes: 10,
                duplicates: 0,
                stray: true,
              })),
              by: null,
            },
            Date.now(),
          ),
        ).toEqual({ marked: 1, more: false });
        expect(PacksSql.select(context.sql).map((p) => p.key)).toEqual([
          parentPack,
          sharedPack,
        ]);
        // Not here yet, so not said: git would ask for a commit this repository can't serve.
        expect(advertisesPull(context.sql, parentId, number)).toBe(false);
        // The adopt chain: the pull, then a release for each owner; the borrow before them.
        for (let i = 0; i < 5; i++) {
          const [row] = context.sql
            .exec<{ id: number; payload: string }>(
              "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'forks/adopt' ORDER BY messageId",
            )
            .toArray();
          if (row === undefined) break;
          context.sql.exec(
            "DELETE FROM actor_queue WHERE messageId = ?",
            row.id,
          );
          await ForksAdopt.adoptStep(
            context,
            JSON.parse(row.payload) as ForksAdopt.AdoptMessage,
            Date.now(),
          );
        }
        const keys = PacksSql.select(context.sql).map((p) => p.key);
        // Adopted: the head is this repository's own, and refs/pull/<n>/head is said again.
        expect(advertisesPull(context.sql, parentId, number)).toBe(true);
        instance.ports = real;
        instance.context = undefined;
        return keys;
      },
    );
    expect(adopted).toEqual([
      {
        source: `r${String(forkId)}`,
        // What the base lists is its own here, and bounds the walk.
        from: [forkPack, betweenPack, heldPack, racedPack],
        head: [feature],
        // The pull's base and the default branch's tip: here both main.
        have: [oid(9999)],
        keys: [
          parentPack,
          sharedPack,
          forkPack,
          betweenPack,
          heldPack,
          racedPack,
        ],
      },
    ]);
    // The adopted pack is the base's own; the head's own pack never listed here, and given back.
    expect(listed).toHaveLength(4);
    expect(listed[3]).toBe(racedPack);
    expect(listed.slice(0, 2)).toEqual([parentPack, sharedPack]);
    expect(listed[2]?.startsWith(`r${String(parentId)}/`)).toBe(true);
    expect(listed).not.toContain(forkPack);
    // Borrowed first, all of them; then again, the one it came to need.
    expect(borrowed).toEqual([
      {
        holder: parentId,
        keys: [forkPack, sharedPack, betweenPack, heldPack, racedPack],
      },
      { holder: parentId, keys: [racedPack] },
    ]);
    // Neither the pack it lists itself, nor the one the other head's pull needs.
    expect(released).toEqual([
      { holder: parentId, keys: [forkPack] },
      { deleted: `r${String(forkId)}`, keys: [forkPack] },
      { holder: parentId, keys: [betweenPack, racedPack] },
      { deleted: "r990304", keys: [betweenPack] },
    ]);
    expect(
      await runInDurableObject(
        domain(parentId),
        (_: RepoDomain, state: DurableObjectState) =>
          PullsSql.selectRow(state.storage.sql, number)?.headGoneAt,
      ),
    ).not.toBeNull();
  });

  it.each([
    {
      missing: "headMissing",
      said: "gone",
      id: 4305,
      login: "adopter-missing",
    },
    {
      missing: "tooLarge",
      said: "too-large",
      id: 4306,
      login: "adopter-large",
    },
    // A fork with too many packs to name sends none.
    { missing: "noPacks", said: "gone", id: 4307, login: "adopter-none" },
    // The owner's plan is full all through the fork's window, or for its first two days.
    { missing: "full", said: "failed", id: 4308, login: "adopter-full" },
    { missing: "fullAtFirst", said: null, id: 4309, login: "adopter-room" },
  ] as const)(
    "gives a deleted head's packs back once its pull is seen to, and says when its head isn't stored: $missing",
    async ({ missing, said, id, login }) => {
      await addAccount(env.directory, { id, login });
      const who = user(id, login);
      const claim = await createClaim(who);
      const made = await service("/repos", claim, {
        owner: { id },
        name: "adopting",
        visibility: "public",
      });
      const parentId = (made.body as { repoId: number }).repoId;
      const parentPack = `r${String(parentId)}/p1.pack`;
      await seed(parentId, 2, parentPack);
      const forked = await service("/forks", claim, {
        parent: { id: parentId },
        owner: { id },
        name: "adopting-fork",
      });
      const forkId = (forked.body as Forks.Created).repoId;
      const forkPack = `r${String(forkId)}/f1.pack`;
      const feature = oid(0xfade);
      await runInDurableObject(
        domain(forkId),
        (_: RepoDomain, state: DurableObjectState) => {
          RefsSql.apply(
            state.storage.sql,
            [{ name: "refs/heads/feature", old: ZERO_OID, new: feature }],
            {
              act: Acts.nobody,
              reason: "push",
              session: null,
            },
            Date.now(),
            false,
          );
          addPack(state.storage.sql, forkPack);
        },
      );
      const opened = await domain(parentId).fetch("https://repo/pulls", {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await seal(who)),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "From the fork",
          head: { ref: "feature", repoId: forkId, oid: feature },
          base: { ref: "main", repoId: parentId },
        }),
      });
      expect(opened.status).toBe(201);
      const number = (await opened.json<{ number: number }>()).number;

      // The head was private when deleted: the base marks the pull and lists nothing of it.
      const adopted: unknown[] = [];
      const released: unknown[] = [];
      let refused = 0;
      const sent = missing === "noPacks" ? [] : [forkPack];
      const listed = await runInDurableObject(
        domain(parentId),
        async (instance: RepoDomain) => {
          const real = instance.portsOf();
          instance.ports = {
            ...real,
            tenant: {
              ...tenant,
              reserve: async (t, body) => {
                if (
                  missing === "full" ||
                  (missing === "fullAtFirst" && refused < 2)
                ) {
                  refused += 1;
                  // Tried again later, so what the head is in is still held.
                  expect(released).toEqual([]);
                  return {
                    ok: false,
                    reason: "over-limit",
                    message: "no room",
                  };
                }
                return tenant.reserve(t, body);
              },
            },
            engine: {
              ...real.engine,
              adopt: async (req) => {
                adopted.push({
                  source: req.source,
                  from: req.from,
                  head: req.head,
                  have: req.have,
                  keys: req.scope.keys,
                });
                return {
                  key: req.key,
                  objects: 0,
                  bytes: 0,
                  duplicates: 0,
                  commits: [],
                  fastForward: false,
                  tooLarge: missing === "tooLarge",
                  headMissing:
                    missing === "headMissing" || missing === "noPacks",
                  forgotten: [],
                };
              },
              deletePacks: async (repo, keys) => {
                released.push({ deleted: repo, keys });
                return keys.length;
              },
            },
            forks: {
              ...real.forks,
              borrow: async () => {},
              release: async (_n, holder, keys) => {
                released.push({ holder, keys });
                return keys;
              },
            },
          };
          instance.context = undefined;
          const context = instance.initContext();
          if (context === undefined) throw new Error("no base");
          const access = { context, claims: undefined, iss: undefined };
          expect(
            ForksOps.headGone(
              access,
              {
                head: forkId,
                live: false,
                seq: 1,
                packs: sent.map((key) => ({
                  key,
                  objects: 1,
                  bytes: 10,
                  duplicates: 0,
                  stray: false,
                })),
                by: null,
              },
              Date.now(),
            ),
          ).toEqual({ marked: 1, more: false });
          expect(PacksSql.select(context.sql).map((p) => p.key)).toEqual([
            parentPack,
          ]);
          // The adopt chain, each step when it's due: the pull, until it's seen to, then the release.
          let at = Date.now();
          for (let step = 0; step < 250; step++) {
            const [row] = context.sql
              .exec<{ id: number; payload: string; due: number }>(
                "SELECT messageId AS id, payload, scheduled AS due FROM actor_queue WHERE type = 'forks/adopt' ORDER BY messageId",
              )
              .toArray();
            if (row === undefined) break;
            at = Math.max(at, row.due);
            context.sql.exec(
              "DELETE FROM actor_queue WHERE messageId = ?",
              row.id,
            );
            await ForksAdopt.adoptStep(
              context,
              JSON.parse(row.payload) as ForksAdopt.AdoptMessage,
              at,
            );
          }
          const keys = PacksSql.select(context.sql).map((p) => p.key);
          // Its ref is said only once its head is this repository's own.
          expect(advertisesPull(context.sql, parentId, number)).toBe(
            said === null,
          );
          instance.ports = real;
          instance.context = undefined;
          return keys;
        },
      );
      expect(adopted).toHaveLength(missing === "full" ? 0 : 1);
      if (missing === "full") expect(refused).toBeGreaterThan(80);
      else expect(refused).toBe(missing === "fullAtFirst" ? 2 : 0);
      expect(listed).toEqual([parentPack]);
      expect(released).toEqual(
        sent.length === 0
          ? []
          : [
              { holder: parentId, keys: sent },
              { deleted: `r${String(forkId)}`, keys: sent },
            ],
      );
      const after = await runInDurableObject(
        domain(parentId),
        (instance: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const context = instance.initContext();
          if (context === undefined) throw new Error("no base");
          const pull = () => ({
            copy: ForksSql.selectHeadCopy(sql, number, feature),
            goneAt: PullsSql.selectRow(sql, number)?.headGoneAt ?? null,
            copying: sql
              .exec(
                "SELECT 1 FROM actor_queue WHERE type = 'forks/copy-head' AND scheduled = 5000",
              )
              .toArray().length,
          });
          const tell = (live: boolean, seq: number) =>
            ForksOps.headGone(
              { context, claims: undefined, iss: undefined },
              { head: forkId, live, seq, packs: [], by: null },
              5000,
            ).marked;
          const deleted = pull();
          // Restored: the mark goes, and its copy is asked for again. A telling sent before it, and
          // arriving after, changes nothing.
          const restored = [tell(true, 3), pull()];
          const late = [tell(false, 2), pull()];
          return {
            held: ForksSql.selectHeld(sql, 10),
            deleted,
            restored,
            late,
          };
        },
      );
      const back = { goneAt: null, copying: said === null ? 0 : 1 };
      expect(after).toMatchObject({
        held: [],
        deleted: { copy: { missing: said }, copying: 0 },
        restored: [1, back],
        late: [0, back],
      });
      expect(after.deleted.goneAt).not.toBeNull();
    },
  );
});
