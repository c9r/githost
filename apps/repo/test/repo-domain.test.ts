// The Repo shell: construction, the gate, can()'s two refusals, and the delete saga's request part.
// Tenant and the directory are fakes on the Domain's ports, so each call they get is visible.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Audit from "@githost/lib/audit";
import type { Principal } from "@githost/lib/claims";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RefsSql from "../src/refs/refs-sql.ts";

const ZERO = "0".repeat(40);
import { enginePacks } from "./fixtures/engine-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;

interface Fakes {
  readonly calls: string[];
  /** Whether the Tenant takes deliveries; while false, each one fails as unreachable. */
  readonly tenant: {
    /** The organization's owners, where the repository's Tenant is one. */
    readonly owners: Set<number>;
    up: boolean;
    full: boolean;
    /** Whether it takes the audit log's copies. */
    audits: boolean;
    /** The role anyone gets from the repository being public, which puts no one inside. */
    floor: Reach.RoleAnswer["role"];
  };
  /** Every audit entry a Tenant was sent, with which Tenant and whose log, in order. */
  readonly audited: (Audit.Entry & { home: number; origin: string })[];
  /** With what an unlist said purged it. */
  readonly causes: (Audit.Cause | null)[];
  /** Every event the Tenant took, in order. */
  readonly sent: { readonly type: string; readonly createdAt?: number }[];
  /** The engine's R2 (enginePacks): the keys stored, and its list and delete calls. */
  readonly stored: Set<string>;
  readonly packCalls: string[];
  /** The beacon's purges, by repository id; `ok` false: each is refused (the purge rate). */
  readonly beacon: { ok: boolean; readonly purged: number[] };
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
): Fakes {
  const calls: string[] = [];
  const renamedRepos = new Set<number>();
  const tenant: Fakes["tenant"] = {
    owners: new Set(),
    up: true,
    full: false,
    audits: true,
    floor: null,
  };
  const audited: Fakes["audited"] = [];
  const causes: Fakes["causes"] = [];
  const sent: { readonly type: string; readonly createdAt?: number }[] = [];
  const stored = new Set<string>();
  const packCalls: string[] = [];
  const beacon = { ok: true, purged: [] as number[] };
  return {
    calls,
    tenant,
    audited,
    causes,
    stored,
    packCalls,
    sent,
    beacon,
    ports: {
      beacon: {
        purge: async (repoId) => {
          beacon.purged.push(repoId);
          return beacon.ok;
        },
      },
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      forks: unusedForks,
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? tenant.floor,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [],
            paths: [],
            countsAs: null,
            cappedBy: null,
            grantVersion: null,
            grant: null,
            stopped: null,
            teams: [],
          };
        },
        grant: () => Promise.reject(new Error("no grant reads here")),
        reserve: async (_t, r) => {
          calls.push(`reserve ${String(r.repoId)}`);
          return tenant.full
            ? {
                ok: false,
                reason: "over-limit",
                message: "the plan's repositories are used",
              }
            : { ok: true, reservationId: "res-1" };
        },
        chargeCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, s) => {
          calls.push(`settle ${s.id}`);
        },
        // The payer is past 80% of its storage; while the Tenant is down, the read fails.
        usage: async () => {
          if (!tenant.up) throw new Error("tenant unreachable");
          return {
            limits: {
              unlimited: false,
              plan: "free",
              label: "Free",
              account: "mona",
              page: "https://githost.test/settings/billing",
              grace: 1.1,
              storageBytes: 1000,
              repoCount: 3,
              ciSeconds: 60_000,
            },
            usage: {
              storageBytes: 850,
              reservedBytes: 0,
              repoCount: 1,
              ciSeconds: 0,
              period: "2026-12",
              engineSeconds: 0,
            },
            warnings: [{ limit: "storage", level: 80 }],
          };
        },
        teamIds: async () => [],
        expandTeams: async () => ({ members: [], next: null }),
        owns: async (_t, id) => tenant.owners.has(id),
        issueTypes: async () => [],
        deliver: async (_t, b) => {
          if (!tenant.up) throw new Error("tenant unreachable");
          for (const e of b.events)
            sent.push(
              e as { readonly type: string; readonly createdAt?: number },
            );
          return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
        },
        removeStatus: () => Promise.resolve(),
        audit: async (home, { origin, copies }) => {
          if (!tenant.audits) throw new Error("tenant unreachable");
          for (const { entry } of copies)
            audited.push({
              ...(JSON.parse(entry) as Audit.Entry),
              home,
              origin,
            });
        },
        unlist: async (_t, repoId, cause) => {
          causes.push(cause);
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      // Listed two at a time, so a purge takes more than one page.
      engine: {
        ...enginePacks(stored, packCalls, 2),
        // A new default branch's hooks: none, with nothing in `.githost/`.
        code: async <A>() => ({
          ok: true as const,
          value: { refs: [] } as A,
        }),
      },
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      directory: {
        claimWiki: () => Promise.reject(new Error("unused")),
        settle: () => Promise.reject(new Error("unused")),
        restore: async (repoId) => {
          calls.push(`restore ${String(repoId)}`);
        },
        markDeleted: async (repoId, deletedBy) => {
          calls.push(
            `markDeleted ${String(repoId)}` +
              (deletedBy === null ? "" : ` by ${String(deletedBy)}`),
          );
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        // Every account asked about is an agent named `person/scout`.
        logins: async (ids) => new Map(ids.map((id) => [id, "person/scout"])),
        move: async (repoId, ownerId, tenantId) => {
          calls.push(
            `move ${String(repoId)} ${String(ownerId)} ${String(tenantId)}`,
          );
          return ownerId === TAKEN_OWNER && !renamedRepos.has(repoId)
            ? "taken"
            : "moved";
        },
        ids: async () => new Map<string, number>(),
        ended: async () => new Set<number>(),
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async (_owners, names) => {
          calls.push(`taken ${names.join(",")}`);
          // The owner already has the first candidate: the second is free.
          return new Set([names[0]?.toLowerCase() ?? ""]);
        },
        rename: async (repoId, name) => {
          calls.push(`rename ${String(repoId)} ${name}`);
          if (name !== "taken") renamedRepos.add(repoId);
          return name === "taken" ? "taken" : "renamed";
        },
      },
    },
  };
}

/** An owner who already has a repository named as the one transferred to it. */
const TAKEN_OWNER = 77;

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

let next = 1000;

async function repo(
  visibility: Repo.Visibility,
  f: Fakes,
  ownerId: number = OWNER,
): Promise<{
  stub: DurableObjectStub<RepoDomain>;
  name: string;
  repoId: number;
}> {
  const repoId = next++;
  const name = "r" + String(repoId);
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: ownerId,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, name, repoId };
}

/** Three packs of the repository's own in the engine's R2, and one of another repository's. */
function storePacks(f: Fakes, repoId: number): void {
  for (const k of ["a", "b", "c"]) f.stored.add(`r${String(repoId)}/${k}.pack`);
  f.stored.add("r999999/other.pack");
  // A code search segment of its own, and another repository's.
  f.stored.add(`search/r${String(repoId)}/1-a.seg`);
  f.stored.add("search/r999999/1-b.seg");
}

/** Run the alarm until nothing due is left (or the object is wiped): each scheduled step made due. */
async function drain(stub: DurableObjectStub<RepoDomain>): Promise<void> {
  for (let i = 0; i < 6; i += 1)
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const live = sql
          .exec("SELECT name FROM sqlite_master WHERE name = 'actor_queue'")
          .toArray();
        if (live.length === 0) return;
        // Everything due now, but the window's end: that's the test's to move.
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type != 'repo/purge'",
        );
        await instance.alarm();
      },
    );
}

async function as(id: number | null): Promise<Record<string, string>> {
  if (id === null) return {};
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: user(id),
  });
  return { Authorization: "Bearer " + seal };
}

describe("Repo shell", () => {
  it("answers not found from an object nobody constructed, and keeps no tables there", async () => {
    const stub = env.RepoDomain.getByName(
      "r987654",
    ) as DurableObjectStub<RepoDomain>;
    for (const [method, path] of [
      ["POST", "/restore"],
      ["GET", "/"],
      ["DELETE", "/"],
    ] as const) {
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: await as(OWNER),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    await runInDurableObject(
      stub,
      (_: RepoDomain, state: DurableObjectState) => {
        const tables = state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .toArray();
        expect(tables).toEqual([]);
      },
    );
  });
  it("constructs once, only from repo's own create", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const again = await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: { kind: "service", purpose: "construct", anonymous: true },
          })),
      },
      body: JSON.stringify({
        repoId: 1,
        ownerId: 1,
        tenantId: 1,
        name: "x",
        visibility: "public",
      }),
    });
    expect(again.status).toBe(409);
    const fromApi = await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "construct", anonymous: true },
          })),
      },
      body: "{}",
    });
    expect(fromApi.status).toBe(403);
    expect(await fromApi.json()).toMatchObject({ type: "service-refused" });
  });

  it("answers the owner with no Tenant call, and a stranger to a private repository not-found", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const mine = await stub.fetch("https://repo/", {
      headers: await as(OWNER),
    });
    expect(mine.status).toBe(200);
    const view = await mine.json<Repo.View>();
    expect(view.permission).toBe("admin");
    expect(f.calls).toEqual([]);
    const theirs = await stub.fetch("https://repo/", {
      headers: await as(OTHER),
    });
    expect(theirs.status).toBe(404);
    expect(f.calls).toEqual([`role ${String(OTHER)}`]);
    const anonymous = await stub.fetch("https://repo/");
    expect(anonymous.status).toBe(404);
  });

  it("says who is inside, keeps no record before a pass, and gives only an administrator the payer's usage", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    f.tenant.floor = "read";
    const { stub } = await repo("public", f);
    const view = async (
      headers: Record<string, string>,
    ): Promise<Repo.View> => {
      const r = await stub.fetch("https://repo/", { headers });
      expect(r.status).toBe(200);
      return r.json<Repo.View>();
    };
    const owner = await view(await as(OWNER));
    expect(owner).toMatchObject({
      inside: true,
      record: false,
      issueFiles: false,
    });
    expect(owner.usage?.warnings).toEqual([{ limit: "storage", level: 80 }]);
    // A reader by grant is inside; someone reading only because it's public isn't; neither sees usage.
    expect(await view(await as(MEMBER))).toMatchObject({
      permission: "read",
      inside: true,
      usage: null,
    });
    expect(await view(await as(OTHER))).toMatchObject({
      permission: "read",
      inside: false,
      usage: null,
    });
    expect(await view({})).toMatchObject({
      permission: "read",
      inside: false,
      usage: null,
    });
    // The payer's Tenant down: the view still answers, without usage.
    f.tenant.up = false;
    expect(await view(await as(OWNER))).toMatchObject({
      inside: true,
      usage: null,
    });
  });

  it("answers a reader who may not act forbidden, and a public repository to anyone", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    const { stub } = await repo("public", f);
    expect((await stub.fetch("https://repo/")).status).toBe(200);
    const edit = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: {
        ...(await as(MEMBER)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ description: "mine now" }),
    });
    expect(edit.status).toBe(403);
    expect((await edit.json<Repo.Error>()).type).toBe("forbidden");
  });

  it("renames by claiming the name in the directory first, and refuses a name the owner already uses", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const patch = async (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<Response> =>
      stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const renamed = await patch(await as(OWNER), { name: "tools" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json<Repo.Val>()).name).toBe("tools");
    expect(f.calls).toEqual([`rename ${String(repoId)} tools`]);

    // Taken: refused before the row changes.
    const taken = await patch(await as(OWNER), { name: "taken" });
    expect(taken.status).toBe(422);
    expect((await taken.json<Repo.Error>()).type).toBe("validation");
    const view = await stub.fetch("https://repo/", {
      headers: await as(OWNER),
    });
    expect((await view.json<Repo.View>()).repo.name).toBe("tools");

    // No rename, no directory call.
    f.calls.length = 0;
    const described = await patch(await as(OWNER), {
      name: "tools",
      description: "Our tools",
    });
    expect(described.status).toBe(200);
    expect(f.calls).toEqual([]);

    // A description is at most 350 characters, as GitHub's: one more is refused, the row unchanged.
    expect(
      (await patch(await as(OWNER), { description: "d".repeat(350) })).status,
    ).toBe(200);
    const long = await patch(await as(OWNER), { description: "d".repeat(351) });
    expect(long.status).toBe(422);
    expect((await long.json<Repo.Error>()).type).toBe("validation");
  });

  it("takes a front's edit on its caller's seal, and refuses a front's claim for another purpose", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const sealed = (await as(OWNER))["Authorization"]?.slice("Bearer ".length);
    const front = async (purpose: string): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose, on: sealed ?? "" },
        })),
      "Content-Type": "application/json",
    });
    const edit = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: await front("collab"),
      body: JSON.stringify({ description: "from the web" }),
    });
    expect(edit.status).toBe(200);
    expect((await edit.json<Repo.Val>()).description).toBe("from the web");
    const other = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: await front("reads"),
      body: JSON.stringify({ description: "not this way" }),
    });
    expect(other.status).toBe(401);
    await other.text();
  });

  it("refuses a seal addressed to another Worker", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(OWNER),
      aud: ["api"],
    });
    const wrong = await stub.fetch("https://repo/", {
      headers: { Authorization: "Bearer " + seal },
    });
    expect(wrong.status).toBe(401);
    await wrong.text();
  });

  it("keeps the acceptance battery's repositories private", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]));
    const { stub } = await repo("private", f, 1);
    for (const visibility of ["public", "internal"]) {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify({ visibility }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        message: "visibility: acceptance repositories are always private",
      });
    }
    const described = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ description: "still private" }),
    });
    expect(described.status).toBe(200);
    await described.text();
    // Nor can they be deleted, by any admin (main's rule; rev-authority's A-338).
    const deleted = await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(deleted.status).toBe(422);
    expect(await deleted.json()).toMatchObject({
      message: "repository: acceptance repositories can't be deleted",
    });
  });

  it("sets the default branch only to a branch that exists (rev-authority's A-337)", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]));
    const { stub } = await repo("private", f);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/next", old: ZERO, new: "a".repeat(40) }],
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
    const patch = async (defaultBranch: string) => {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify({ defaultBranch }),
      });
      return {
        status: res.status,
        body: await res.json<{ message?: string; defaultBranch?: string }>(),
      };
    };
    for (const missing of ["nowhere", "refs/heads/next"]) {
      const r = await patch(missing);
      expect(r.status).toBe(422);
      expect(r.body.message).toBe(
        `default_branch: ${missing} is not a branch of this repository`,
      );
    }
    const ok = await patch("next");
    expect(ok.status).toBe(200);
    expect(ok.body.defaultBranch).toBe("next");
  });

  it("purges the beacon once a public repository stops being public, and for nothing else", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const edit = async (body: Repo.Edit): Promise<void> => {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: {
          ...(await as(OWNER)),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    };
    // Still public (a description, a rename): no cache holds anything a stranger may not read.
    await edit({ description: "the same" });
    await edit({ name: "renamed" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([]);
    // Private: purged once, after the change committed.
    await edit({ visibility: "private" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([repoId]);
    // Public again needs none: "not public" is never kept.
    await edit({ visibility: "public" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([repoId]);

    // Deleted while public: purged. Deleted while private: nothing to purge.
    const shown = await repo("public", f);
    const hidden = await repo("private", f);
    for (const r of [shown, hidden]) {
      const del = await r.stub.fetch("https://repo/", {
        method: "DELETE",
        headers: await as(OWNER),
      });
      expect(del.status).toBe(204);
      await drain(r.stub);
    }
    expect(f.beacon.purged).toEqual([repoId, shown.repoId]);
  });

  it("tells its wiki before answering when it goes private, is archived or is deleted; fails closed when it can't (program#395)", async () => {
    const f = fakes();
    const told: { wikiId: number; visibility: string; state: string }[] = [];
    const archivedTold: boolean[] = [];
    const hasWikiTold: boolean[] = [];
    let up = true;
    const withWiki = async (
      visibility: Repo.Visibility,
    ): Promise<DurableObjectStub<RepoDomain>> => {
      const { stub } = await repo(visibility, f);
      await runInDurableObject(
        stub,
        (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE repo SET wiki_id = 4242");
          // The context carries the ports it was built with: rebuilt on the next call.
          instance.context = undefined;
          instance.ports = {
            ...f.ports,
            wikis: {
              construct: () => Promise.reject(new Error("unused")),
              sync: async (wikiId, s) => {
                if (!up) throw new Error("the wiki is unreachable");
                told.push({ wikiId, visibility: s.visibility, state: s.state });
                archivedTold.push(s.archived);
                hasWikiTold.push(s.hasWiki);
              },
            },
          };
        },
      );
      return stub;
    };
    const patch = (
      stub: DurableObjectStub<RepoDomain>,
      body: Repo.Edit,
    ): Promise<Response> =>
      as(OWNER).then((h) =>
        stub.fetch("https://repo/", {
          method: "PATCH",
          headers: { ...h, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const queued = (stub: DurableObjectStub<RepoDomain>): Promise<number> =>
      runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM actor_queue WHERE type = 'wiki/sync'",
            )
            .one().n,
      );

    // Public to private: the wiki heard it before the answer, with no queue run.
    const a = await withWiki("public");
    expect((await patch(a, { visibility: "private" })).status).toBe(200);
    expect(told).toEqual([
      { wikiId: 4242, visibility: "private", state: "live" },
    ]);
    // A description doesn't narrow anything: left to the queue.
    expect((await patch(a, { description: "the same" })).status).toBe(200);
    expect(told.length).toBe(1);

    // Deleted: told before the 204.
    const b = await withWiki("public");
    const del = await b.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(del.status).toBe(204);
    expect(told.at(-1)).toMatchObject({ state: "deleted" });

    // Unreachable: never "done". The edit holds, a 503 says ask again, and the queued sync retries.
    up = false;
    const c = await withWiki("public");
    const res = await patch(c, { visibility: "private" });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await queued(c)).toBeGreaterThan(0);
    up = true;
    await drain(c);
    expect(told.at(-1)).toEqual({
      wikiId: 4242,
      visibility: "private",
      state: "live",
    });
    // Archived: told before the answer, so no page is saved or pushed once it's said to be.
    const before = archivedTold.length;
    expect((await patch(c, { settings: { archived: true } })).status).toBe(200);
    expect(archivedTold.slice(before)).toEqual([true]);
    // Its wiki turned off (has_wiki): told before the answer, as GitHub hides it at once.
    const heard = hasWikiTold.length;
    expect((await patch(c, { settings: { hasWiki: false } })).status).toBe(200);
    expect(hasWikiTold.slice(heard)).toEqual([false]);
  });

  it("retries a refused purge, and stops once the beacon's max-age has done its work", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    f.beacon.ok = false;
    const res = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(res.status).toBe(200);
    const pending = (): Promise<string[]> =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'repo/beacon-purge'",
          )
          .toArray()
          .map((r) => r.payload),
      );
    // One pass: the purge made due now, the alarm run once.
    const once = (): Promise<void> =>
      runInDurableObject(
        stub,
        async (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type = 'repo/beacon-purge'",
          );
          await instance.alarm();
        },
      );
    // Refused: tried, and rescheduled with its next attempt.
    await once();
    expect(f.beacon.purged).toEqual([repoId]);
    const [first] = await pending();
    expect(JSON.parse(first ?? "{}")).toMatchObject({ attempt: 1 });
    await once();
    expect(f.beacon.purged).toEqual([repoId, repoId]);
    expect(await pending()).toHaveLength(1);
    // Made a minute ago: every kept "public" has expired, so the next refusal is the last.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET payload = json_set(payload, '$.since', 0) WHERE type = 'repo/beacon-purge'",
        );
      },
    );
    await once();
    expect(f.beacon.purged).toHaveLength(3);
    expect(await pending()).toEqual([]);
  });

  it("deletes into the window: 204 at once, not-found after, the name held, nothing wiped", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    f.tenant.up = false;
    const before = Date.now();
    const del = await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(del.status).toBe(204);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(404);
    // The saga marks the directory first, then waits: the Tenant hasn't acked the deleted event.
    await drain(stub);
    // The directory learns who deleted it: the restore page names them.
    expect(f.calls).toEqual([
      `markDeleted ${String(repoId)} by ${String(OWNER)}`,
    ]);
    f.tenant.up = true;
    await drain(stub);
    expect(f.calls).toEqual([
      `markDeleted ${String(repoId)} by ${String(OWNER)}`,
      expect.stringMatching(new RegExp(`^settle delete:${String(repoId)}:`)),
    ]);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        expect(
          sql.exec<{ state: string }>("SELECT state FROM repo").one().state,
        ).toBe("deleted");
        const purge = sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'repo/purge'",
          )
          .one();
        expect(purge.scheduled).toBeGreaterThanOrEqual(
          before + RESTORE_WINDOW_MS,
        );
        // What the Tenant was told: out of the listing, not removed.
        const sent = f.sent.map((e) => e.type);
        expect(sent).toContain("repo/deleted");
        expect(sent).not.toContain("repo/removed");
      },
    );
  });

  it("restores within the window, as itself: the payer reserves, the directory row comes back, its packs kept", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    storePacks(f, repoId);
    const restore = async (id: number | null): Promise<Response> =>
      stub.fetch("https://repo/restore", {
        method: "POST",
        headers: await as(id),
      });
    expect((await restore(OWNER)).status).toBe(409);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    // Still settling: the window's parts haven't run.
    expect((await restore(OWNER)).status).toBe(409);
    await drain(stub);
    expect((await restore(OTHER)).status).toBe(404);
    f.tenant.full = true;
    const refused = await restore(OWNER);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ type: "over-limit" });
    f.tenant.full = false;
    const back = await restore(OWNER);
    expect(back.status).toBe(200);
    expect(await back.json<Repo.Val>()).toMatchObject({
      repoId,
      state: "live",
    });
    await drain(stub);
    expect(f.calls.slice(-2)).toEqual([
      `restore ${String(repoId)}`,
      "settle restore:res-1",
    ]);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(200);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const created = f.sent.findLast((e) => e.type === "repo/created");
        const row = sql
          .exec<{ createdAt: number }>(
            "SELECT created_at AS createdAt FROM repo",
          )
          .one();
        expect(created?.createdAt).toBe(row.createdAt);
        // The old window's purge finds the deletion gone and does nothing.
        sql.exec("UPDATE actor_queue SET scheduled = 0");
      },
    );
    await drain(stub);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(200);
    // The purge's parts never ran, before the restore or after the old window's end: the name was
    // never released nor the listing dropped, and part 5, which releases the packs, starts only
    // once a purge does (purgedAt), so a restorable repository's packs are never listed to delete.
    expect(f.calls.filter((c) => /^(release|unlist) /.test(c))).toEqual([]);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        expect(sql.exec("SELECT * FROM repo_deletion").toArray()).toEqual([]);
        expect(
          sql.exec<{ state: string }>("SELECT state FROM repo").one().state,
        ).toBe("live");
      },
    );
    // The packs were never listed for deletion: only a purge does that, and none began.
    expect(f.packCalls).toEqual([]);
    expect(f.stored.size).toBe(6);
  });

  it("ends a purged repository's open imports: an upload aborted, a completed object deleted", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const prefix = `tmp/imports/r${String(repoId)}/`;
    const open = await env.packs.createMultipartUpload(prefix + "open");
    await env.packs.put(prefix + "done", "PACK");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO imports (import_id, upload_id, object_key, until, size) VALUES (?, ?, ?, ?, NULL), (?, ?, ?, ?, 4)",
          "open",
          open.uploadId,
          prefix + "open",
          Date.now() + 86_400_000,
          "done",
          "unused",
          prefix + "done",
          Date.now() + 86_400_000,
        );
      },
    );
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    expect(
      (
        await stub.fetch("https://repo/purge", {
          method: "POST",
          headers: await as(OWNER),
        })
      ).status,
    ).toBe(202);
    await drain(stub);
    expect(await env.packs.head(prefix + "done")).toBeNull();
    const aborted = await env.packs
      .resumeMultipartUpload(prefix + "open", open.uploadId)
      .uploadPart(1, "x")
      .then(
        () => false,
        () => true,
      );
    expect(aborted).toBe(true);
  });

  it("is deleted for good only by an owner signed in: never an admin, an agent, a token or a connected app", async () => {
    const ADMIN = 41;
    const ORG_OWNER = 42;
    const AGENT = 43;
    const f = fakes(
      new Map([
        [ADMIN, "admin"],
        [ORG_OWNER, "admin"],
        [AGENT, "admin"],
      ]),
    );
    f.tenant.owners.add(ORG_OWNER);
    const { stub } = await repo("private", f);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    const purge = async (
      sub: Principal,
    ): Promise<{ status: number; type?: string | undefined }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub,
      });
      const r = await stub.fetch("https://repo/purge", {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      return r.status === 202
        ? { status: 202 }
        : {
            status: r.status,
            type: (await r.json<{ type: string }>()).type,
          };
    };
    const signIn = { status: 403, type: "sign-in-required" };
    expect(
      await purge({
        ...user(OWNER),
        credential: { kind: "token", id: "t1", expiresAt: null },
      }),
    ).toEqual(signIn);
    // A connected app has no reach here at all.
    expect(
      await purge({
        ...user(OWNER),
        kind: "connector",
        credential: { kind: "connector", app: "app" },
      }),
    ).toMatchObject({ status: 404 });
    // A deleted repository is its owner's people's alone (can.ts factsOf): a collaborator, even an
    // admin, and its owner's own agent, with every right its owner could give it, don't reach it.
    expect(await purge(user(ADMIN))).toMatchObject({ status: 404 });
    expect(await purge(user(OTHER))).toMatchObject({ status: 404 });
    expect(
      await purge({
        ...user(AGENT),
        kind: "agent",
        owner: OWNER,
        chain: [OWNER],
        grantVersion: 0,
        credential: { kind: "token", id: "t2", expiresAt: null },
      }),
    ).toMatchObject({ status: 404 });
    expect(await purge(user(ORG_OWNER))).toEqual({ status: 202 });
  });

  it("purges by its owner, or at the window's end, freeing the name and wiping the object", async () => {
    for (const how of ["admin", "window"] as const) {
      const f = fakes();
      const { stub, repoId } = await repo("private", f);
      storePacks(f, repoId);
      // A flight's parts (clone-via-r2.md), and another repository's.
      f.stored.add(`flights/r${String(repoId)}/f1/0`);
      f.stored.add(`flights/r${String(repoId)}/f1/1`);
      f.stored.add("flights/r999999/f2/0");
      const purge = (headers: Record<string, string>): Promise<Response> =>
        stub.fetch("https://repo/purge", { method: "POST", headers });
      expect((await purge(await as(OWNER))).status).toBe(409);
      await stub.fetch("https://repo/", {
        method: "DELETE",
        headers: await as(OWNER),
      });
      await drain(stub);
      if (how === "admin") {
        expect((await purge(await as(OTHER))).status).toBe(404);
        expect((await purge(await as(OWNER))).status).toBe(202);
      } else
        await runInDurableObject(
          stub,
          (_instance: RepoDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              "UPDATE repo_deletion SET restorable_until = 0",
            );
            state.storage.sql.exec(
              "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/purge'",
            );
          },
        );
      await drain(stub);
      expect(f.calls.slice(-3), how).toEqual([
        expect.stringMatching(new RegExp(`^settle purge:${String(repoId)}:`)),
        `unlist ${String(repoId)}`,
        `release ${String(repoId)}`,
      ]);
      // The name is free at once; the packs wait out the grace (a fetch planned before the purge
      // may still be reading them), then go a page a step. Another repository's stay.
      expect(f.packCalls, how).toEqual([]);
      expect(f.stored.size, how).toBe(9);
      await runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE repo_deletion SET purged_at = purged_at - ?",
            PacksActor.PURGE_GRACE_MS,
          );
        },
      );
      await drain(stub);
      expect([...f.stored], how).toEqual([
        "r999999/other.pack",
        "search/r999999/1-b.seg",
        "flights/r999999/f2/0",
      ]);
      expect(f.packCalls, how).toEqual([
        "list search",
        "delete",
        "list search",
        "list flights",
        "delete",
        "list flights",
        "list",
        "delete",
        "list",
        "delete",
        "list",
      ]);
      await runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          expect(
            state.storage.sql
              .exec("SELECT name FROM sqlite_master WHERE name = 'repo'")
              .toArray(),
          ).toEqual([]);
        },
      );
      expect(
        (
          await stub.fetch("https://repo/restore", {
            method: "POST",
            headers: await as(OWNER),
          })
        ).status,
      ).toBe(404);
    }
  });

  it("keeps its packs and its storage while it's still telling its pulls' bases, though that's held", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    storePacks(f, repoId);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    expect(
      (
        await stub.fetch("https://repo/purge", {
          method: "POST",
          headers: await as(OWNER),
        })
      ).status,
    ).toBe(202);
    await drain(stub);
    // Past the grace, with a forks/head-gone held, as after its receiver threw: the purge waits.
    const tables = (): Promise<number> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT name FROM sqlite_master WHERE name = 'repo'")
            .toArray().length,
      );
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "UPDATE repo_deletion SET purged_at = purged_at - ?",
          PacksActor.PURGE_GRACE_MS,
        );
        QueueSql.enqueue(
          sql,
          { type: "forks/head-gone", cursor: 0 },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: 0 },
        );
        sql.exec(
          "UPDATE actor_queue SET attempts = 3, heldUntil = ? WHERE type = 'forks/head-gone'",
          Date.now() + 6 * 3_600_000,
        );
      },
    );
    for (let i = 0; i < 3; i++)
      await runInDurableObject(
        stub,
        async (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/delete'",
          );
          await instance.alarm();
        },
      );
    expect(f.stored.size).toBe(6);
    expect(await tables()).toBe(1);
    // Told (or dropped), it goes on.
    await drain(stub);
    expect([...f.stored]).toEqual([
      "r999999/other.pack",
      "search/r999999/1-b.seg",
    ]);
    expect(await tables()).toBe(0);
  });

  it("hands an agent's repository back within one payer: the directory moves it, a taken name changes nothing", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "retire", for: OWNER },
    });
    const transfer = (body: Repo.Transfer, by = seal) =>
      stub.fetch("https://repo/transfer", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + by,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const owner = () =>
      runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ o: number }>("SELECT owner_id AS o FROM repo")
            .one().o,
      );
    const handed = await transfer({
      from: OWNER,
      to: 88,
      toTenant: OWNER,
      generation: 5,
      reason: "retire",
    });
    expect(handed.status).toBe(200);
    expect((await handed.json<Repo.Val>()).ownerId).toBe(88);
    await drain(stub);
    // Moved before the owner changed, then relisted at the owner the object holds; one payer
    // settles nothing.
    const moves = f.calls.filter((c) => c.startsWith("move "));
    expect(moves).toEqual([
      `move ${String(repoId)} 88 ${String(OWNER)}`,
      `move ${String(repoId)} 88 ${String(OWNER)}`,
    ]);
    expect(f.calls.filter((c) => c.startsWith("settle transfer"))).toEqual([]);
    // A front's transfer by the new owner, to one who has a repository by this name.
    const front = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "transfer", for: 88 },
    });
    const taken = await transfer(
      {
        from: 88,
        to: TAKEN_OWNER,
        toTenant: OWNER,
        generation: 6,
        reason: "user",
      },
      front,
    );
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      type: "conflict",
      message: "the new owner already has a repository named web",
    });
    expect(await owner()).toBe(88);
  });

  it("names a retire hand-back that collides `<name>-<agent>-N` rather than leave it with the agent", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "retire", for: TAKEN_OWNER },
    });
    const res = await stub.fetch("https://repo/transfer", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: OWNER,
        to: TAKEN_OWNER,
        toTenant: OWNER,
        generation: 5,
        reason: "retire",
      } satisfies Repo.Transfer),
    });
    expect(res.status).toBe(200);
    expect(await res.json<Repo.Val>()).toMatchObject({
      ownerId: TAKEN_OWNER,
      name: "web-scout-2",
    });
    const id = String(repoId);
    expect(
      f.calls.filter((c) => /^(move|taken|rename) /.test(c)).slice(0, 4),
    ).toEqual([
      `move ${id} ${String(TAKEN_OWNER)} ${String(OWNER)}`,
      "taken web-scout,web-scout-2,web-scout-3,web-scout-4,web-scout-5,web-scout-6,web-scout-7,web-scout-8,web-scout-9,web-scout-10",
      `rename ${id} web-scout-2`,
      `move ${id} ${String(TAKEN_OWNER)} ${String(OWNER)}`,
    ]);
  });
});

describe("the record of who changed whether a repository can be reached", () => {
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<number> => {
    const res = await stub.fetch("https://repo" + path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    await res.text();
    return res.status;
  };
  // Each repository's log begins with its making (repo-create.test.ts): what follows is each test's.
  const short = (f: Fakes): unknown[] =>
    f.audited
      .slice(1)
      .map((e) => [e.home, e.what, e.by?.id ?? null, e.before, e.after]);

  it("says who made it public, and nothing for an edit that leaves that alone", async () => {
    const f = fakes();
    const { stub, name, repoId } = await repo("private", f);
    const patch = async (body: unknown): Promise<number> =>
      send(stub, "PATCH", "/", await as(OWNER), body);
    expect(await patch({ description: "a site" })).toBe(200);
    expect(await patch({ visibility: "public" })).toBe(200);
    expect(await patch({ visibility: "public" })).toBe(200);
    await drain(stub);
    expect(f.audited[0]).toMatchObject({
      by: null,
      what: "repository",
      before: null,
      after: { state: "live", visibility: "private", ownerId: OWNER },
    });
    expect(f.audited.slice(1)).toEqual([
      {
        v: 1,
        act: expect.any(String) as string,
        at: expect.any(Number) as number,
        by: { kind: "user", id: OWNER, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what: "visibility",
        who: null,
        on: { kind: "repository", id: repoId },
        before: { visibility: "private" },
        after: { visibility: "public" },
        home: OWNER,
        origin: name,
      },
    ]);
  });

  it("tells both owners of a transfer", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const front = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "transfer", for: OWNER },
    });
    expect(
      await send(
        stub,
        "POST",
        "/transfer",
        { Authorization: "Bearer " + front },
        { from: OWNER, to: 88, toTenant: 88, generation: 5, reason: "user" },
      ),
    ).toBe(200);
    await drain(stub);
    const moved = ["owner", OWNER, { ownerId: OWNER }, { ownerId: 88 }];
    expect(short(f)).toEqual([
      [OWNER, ...moved],
      [88, ...moved],
    ]);
    const removed = f.sent.find((e) => e.type === "repo/removed");
    expect(removed).toMatchObject({
      why: "repository-transferred",
      cause: { act: f.audited[1]?.act, by: { id: OWNER } },
    });
  });

  it("has the delete, the restore and the purge, and the purge waits until its owner has them", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const remove = async (): Promise<number> =>
      send(stub, "DELETE", "/", await as(OWNER));
    expect(await remove()).toBe(204);
    await drain(stub);
    expect(await send(stub, "POST", "/restore", await as(OWNER))).toBe(200);
    await drain(stub);
    expect(await remove()).toBe(204);
    await drain(stub);
    const [live, deleted, deleting] = ["live", "deleted", "deleting"].map(
      (state) => ({ state }),
    );
    const before = [
      [OWNER, "repository", OWNER, live, deleted],
      [OWNER, "repository", OWNER, deleted, live],
      [OWNER, "repository", OWNER, live, deleted],
    ];
    expect(short(f)).toEqual(before);
    // The window ends while the owner's Tenant can't take the log's copies.
    f.tenant.audits = false;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("UPDATE repo_deletion SET restorable_until = 0");
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/purge'",
        );
      },
    );
    await drain(stub);
    expect(f.calls).not.toContain(`unlist ${String(repoId)}`);
    f.tenant.audits = true;
    await drain(stub);
    expect(f.calls).toContain(`unlist ${String(repoId)}`);
    expect(short(f)).toEqual([
      ...before,
      [OWNER, "repository", null, deleted, deleting],
    ]);
    // Nobody did it: it followed from the delete.
    const purged = f.audited.at(-1);
    expect(purged?.from).toEqual({
      act: f.audited.at(-2)?.act,
      why: "window-ended",
    });
    expect(f.causes).toEqual([
      { act: purged?.act, by: null, admin: false, through: null },
    ]);
  });
});

describe("point-in-time recovery (S(api, admin))", () => {
  it("is api's administrator seal's alone, and says when the storage refuses the moment", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const admin = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose: "admin", for: 1 },
        })),
    };
    const pitr = (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<Response> =>
      stub.fetch("https://repo/pitr", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    // The repository's own admin is not a site administrator.
    expect((await pitr(await as(OWNER), { at: Date.now() })).status).toBe(401);
    for (const bad of [{}, { at: "yesterday" }, { bookmark: "" }, []])
      expect([bad, (await pitr(admin, bad)).status]).toEqual([bad, 400]);
    // workerd keeps no history: the moment is refused with the storage's reason, not a 500.
    for (const to of [{ at: Date.now() - 60_000 }, { bookmark: "nonsense" }]) {
      const refused = await pitr(admin, to);
      expect([to, refused.status]).toEqual([to, 422]);
      expect(await refused.text()).toContain("point-in-time recovery refused");
    }
    // POST /pitr/restart calls ctx.abort(), which the Workers pool can't watch from its own isolate
    // (the abort ends the test's too); api's admin.test sees it called, after a recovery only.
  });
});

describe("what an agent spent on an issue here (POST /spend/goal, program #389)", () => {
  const MINE = 1_099_511_700_010;
  const STRANGER = 1_099_511_700_011;
  const STRANGER_OWNER = 99;
  const tell = async (
    stub: DurableObjectStub<RepoDomain>,
    agentId: number,
    ownerId: number,
    issue: { number: number } | { path: string },
    microUsd: number,
    purpose = "usage/goal",
    chain: readonly number[] = [],
    budgetId = agentId,
  ): Promise<{ status: number; accepted?: boolean }> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, for: agentId },
    });
    const res = await stub.fetch("https://repo/spend/goal", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ownerId,
        chain,
        budgetId,
        issue,
        microUsd,
        at: 5,
      }),
    });
    return res.status === 200
      ? { status: 200, ...(await res.json<{ accepted: boolean }>()) }
      : { status: res.status };
  };
  const kept = async (
    stub: DurableObjectStub<RepoDomain>,
  ): Promise<unknown[]> =>
    await runInDurableObject(stub, (_i, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "SELECT subject, agent_id, budget_id, owner_id, micro_usd, at FROM costs ORDER BY subject, agent_id, budget_id",
        )
        .toArray(),
    );

  /** An agent's home answers it unrestricted (a grant of null): its owner's role is its reach. */
  const unrestricted = (
    stub: DurableObjectStub<RepoDomain>,
    f: Fakes,
  ): Promise<void> =>
    runInDurableObject(stub, (instance: RepoDomain) => {
      instance.ports = {
        ...f.ports,
        tenant: {
          ...f.ports.tenant,
          grant: async (_homeId, accountId) => ({
            accountId,
            version: 0,
            grant: null,
            stopped: null,
            stoppedBy: null,
            resumedAt: null,
            retiredAt: null,
          }),
        },
      };
    });

  it("keeps what an agent has spent on an issue that's here, by the budget it came from, the larger each time", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    expect(await tell(stub, MINE, OWNER, { number: 1 }, 300)).toEqual({
      status: 200,
      accepted: true,
    });
    // A late or repeated message never takes it back.
    await tell(stub, MINE, OWNER, { number: 1 }, 100);
    // From another budget, it's another sum.
    const ABOVE = MINE - 1;
    await tell(stub, MINE, OWNER, { number: 1 }, 50, undefined, [], ABOVE);
    const row = { subject: "#1", agent_id: MINE, owner_id: OWNER, at: 5 };
    expect(await kept(stub)).toEqual([
      { ...row, budget_id: ABOVE, micro_usd: 50 },
      { ...row, budget_id: MINE, micro_usd: 300 },
    ]);
  });

  it("refuses an issue that isn't here, and an agent that can't read here", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    expect(await tell(stub, MINE, OWNER, { number: 7 }, 300)).toEqual({
      status: 200,
      accepted: false,
    });
    expect(
      await tell(stub, MINE, OWNER, { path: "issues/none.md" }, 300),
    ).toEqual({ status: 200, accepted: false });
    // Another owner's agent aiming its goal at an issue in a private repository it can't read.
    expect(
      await tell(stub, STRANGER, STRANGER_OWNER, { number: 1 }, 300),
    ).toEqual({ status: 200, accepted: false });
    expect(await kept(stub)).toEqual([]);
    // Only auth's usage/goal claim is let in.
    expect(
      (await tell(stub, MINE, OWNER, { number: 1 }, 300, "retire")).status,
    ).toBe(401);
  });

  it("keeps what a rule's sessions spent, the larger each time, and answers it to a reader (githost#114)", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const tellRule = async (
      agentId: number,
      body: Record<string, unknown>,
      purpose = "usage/cause",
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: agentId },
      });
      const res = await stub.fetch("https://repo/spend/rule", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    const rule = {
      ownerId: OWNER,
      kind: "mod",
      rule: "staleStatus",
      budgetId: MINE,
      microUsd: 300,
      at: 9,
    };
    expect(await tellRule(MINE, rule)).toBe(204);
    // A late or repeated message never takes it back.
    expect(
      await tellRule(MINE, {
        ...rule,
        microUsd: 100,
        at: 6,
      }),
    ).toBe(204);
    expect(
      await tellRule(STRANGER, {
        ...rule,
        ownerId: STRANGER_OWNER,
        microUsd: 900,
      }),
    ).toBe(204);
    expect(
      await tellRule(MINE, {
        ...rule,
        kind: "assignment",
        rule: "",
        microUsd: 40,
      }),
    ).toBe(204);
    expect(await tellRule(MINE, { ...rule, kind: "Not a kind" })).toBe(400);
    expect(await tellRule(MINE, { ...rule, ownerId: 0 })).toBe(400);
    expect(await tellRule(MINE, { ...rule, budgetId: 0 })).toBe(400);
    // Only auth's usage/cause claim is let in.
    expect(await tellRule(MINE, rule, "usage/goal")).toBe(401);
    const read = async (
      query: string,
      who: number,
    ): Promise<{ status: number; body?: unknown }> => {
      const seal = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "collab",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: user(who),
          }),
        },
      });
      const res = await stub.fetch("https://repo/spend/rules" + query, {
        headers: { Authorization: "Bearer " + seal },
      });
      return res.status === 200
        ? { status: 200, body: await res.json() }
        : { status: res.status };
    };
    expect(await read("?limit=2", OWNER)).toEqual({
      status: 200,
      body: {
        rows: [
          {
            ...rule,
            agentId: STRANGER,
            ownerId: STRANGER_OWNER,
            microUsd: 900,
          },
          { ...rule, agentId: MINE, ownerId: OWNER },
        ],
        more: true,
      },
    });
    expect((await read("?limit=0", OWNER)).status).toBe(400);
    // Someone who can't read this private repository learns nothing of it.
    expect((await read("", 4242)).status).toBe(404);
  });

  it("reaches the repository as the agent's own seal would: through its chain", async () => {
    // An agent another agent made, its reach here through its maker's: asked with no chain, it
    // read as a stranger and its spend went to "Not said" for good.
    const MAKER = 1_099_511_700_012;
    const base = fakes();
    const f: Fakes = {
      ...base,
      ports: {
        ...base.ports,
        tenant: {
          ...base.ports.tenant,
          role: async (t, q) => {
            const answer = await base.ports.tenant.role(t, q);
            return q.chain.includes(MAKER)
              ? { ...answer, role: "read", inside: true }
              : answer;
          },
        },
      },
    };
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
        );
      },
    );
    expect(
      await tell(stub, MINE, OWNER, { number: 1 }, 300, "usage/goal", [
        MAKER,
        OWNER,
      ]),
    ).toEqual({ status: 200, accepted: true });
    expect(await tell(stub, MINE, OWNER, { number: 1 }, 300)).toEqual({
      status: 200,
      accepted: false,
    });
  });

  it("says an agent's budget is used up at work on an issue here, once for each funding, with no amount", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    const BUDGET = MINE - 1;
    const spent = async (
      over: Record<string, unknown> = {},
      { agentId = MINE, purpose = "usage/goal" } = {},
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: agentId },
      });
      const res = await stub.fetch("https://repo/spend/spent", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ownerId: OWNER,
          chain: [],
          budgetId: BUDGET,
          issue: { number: 1 },
          funded: 100,
          ...over,
        }),
      });
      return res.status;
    };
    const events = (): Promise<unknown[]> =>
      runInDurableObject(stub, (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT type, actor_id, subject_kind, subject_id, payload FROM repo_events WHERE type = 'budget.spent' ORDER BY seq",
          )
          .toArray(),
      );
    expect(await spent()).toBe(204);
    const said = {
      type: "budget.spent",
      actor_id: MINE,
      subject_kind: "budget",
      subject_id: String(BUDGET),
      payload: JSON.stringify({ issue: 1, path: null, title: "t" }),
    };
    expect(await events()).toEqual([said]);
    // Told again, or of an older funding: nothing more.
    await spent();
    await spent({ funded: 90 });
    expect(await events()).toEqual([said]);
    // Given more, and used up again.
    await spent({ funded: 200 });
    expect(await events()).toEqual([said, said]);
    // It's no spend here, and no spend takes it back.
    await tell(stub, MINE, OWNER, { number: 1 }, 300, undefined, [], BUDGET);
    await spent({ funded: 200 });
    expect(await events()).toHaveLength(2);
    // Of an issue that isn't here, or by an agent that can't read here: nothing.
    expect(await spent({ issue: { number: 7 }, funded: 300 })).toBe(204);
    expect(
      await spent(
        { ownerId: STRANGER_OWNER, funded: 300 },
        { agentId: STRANGER },
      ),
    ).toBe(204);
    expect(await events()).toHaveLength(2);
    expect(await spent({ funded: "now" })).toBe(400);
    expect(await spent({}, { purpose: "usage/cause" })).toBe(401);
  });

  it("answers what was spent here to a reader, largest first, and one issue's by number (GET /spend)", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#1', 5, 5, 40, 300, 9), (':issues/x.md', 5, 5, 40, 50, 7)",
      );
      state.storage.sql.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#1', 6, 5, 40, 900, 8)",
      );
      // A rule's, and one that spent nothing: no issue's.
      state.storage.sql.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('mod/stale', 6, 5, 40, 5000, 8), ('#1', 7, 5, 40, 0, 8)",
      );
      // Issue 2 is an issue file's: kept by its number, answered by its path.
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, path, at) VALUES (2, 'file', 'issues/held.md', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#2', 6, 5, 40, 20, 6)",
      );
    });
    const read = async (
      query: string,
      who: number,
    ): Promise<{ status: number; body?: unknown }> => {
      const seal = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "collab",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: user(who),
          }),
        },
      });
      const res = await stub.fetch("https://repo/spend" + query, {
        headers: { Authorization: "Bearer " + seal },
      });
      return res.status === 200
        ? { status: 200, body: await res.json() }
        : { status: res.status };
    };
    expect(await read("?limit=2", OWNER)).toEqual({
      status: 200,
      body: {
        rows: [
          {
            issue: { number: 1 },
            title: null,
            agentId: 6,
            budgetId: 5,
            ownerId: 40,
            microUsd: 900,
            at: 8,
          },
          {
            issue: { number: 1 },
            title: null,
            agentId: 5,
            budgetId: 5,
            ownerId: 40,
            microUsd: 300,
            at: 9,
          },
        ],
        more: true,
      },
    });
    expect((await read("", OWNER)).body).toMatchObject({
      rows: [
        {},
        {},
        { issue: { path: "issues/x.md" }, microUsd: 50 },
        { issue: { path: "issues/held.md" }, microUsd: 20 },
      ],
      more: false,
    });
    // No issue numbered 7 here: nothing, rather than another issue's rows.
    expect((await read("?number=7", OWNER)).body).toEqual({
      rows: [],
      more: false,
    });
    expect((await read("?number=1&path=x", OWNER)).status).toBe(400);
    // Someone who can't read this private repository learns nothing of it.
    expect((await read("", 4242)).status).toBe(404);
    // Only a front's page reads it: the rows are unfiltered, so never on the caller's own credential.
    const own = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(OWNER),
    });
    expect(
      (
        await stub.fetch("https://repo/spend", {
          headers: { Authorization: "Bearer " + own },
        })
      ).status,
    ).toBe(401);
  });
});
