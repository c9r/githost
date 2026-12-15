// The Repo shell: construction, the gate, can()'s two refusals, and the delete saga's request part.
// Tenant and the directory are fakes on the Domain's ports, so each call they get is visible.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import { enginePacks, noEngine } from "./fixtures/engine-fake.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;

interface Fakes {
  readonly calls: string[];
  /** Whether the Tenant takes deliveries; while false, each one fails as unreachable. */
  readonly tenant: { up: boolean };
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
): Fakes {
  const calls: string[] = [];
  const tenant = { up: true };
  return {
    calls,
    tenant,
    ports: {
      tenant: {
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? null,
            epoch: 1,
            refs: [],
            paths: [],
            grantVersion: null,
            grant: null,
            teams: [],
          };
        },
        reserve: async () => ({ ok: true, reservationId: "res-1" }),
        settle: async (_t, s) => {
          calls.push(`settle ${s.id}`);
        },
        teamIds: async () => [],
        deliver: async (_t, b) => {
          if (!tenant.up) throw new Error("tenant unreachable");
          return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
        },
        unlist: async (_t, repoId) => {
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      engine: noEngine,
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      directory: {
        markDeleting: async (repoId) => {
          calls.push(`markDeleting ${String(repoId)}`);
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        move: async () => {},
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  session: null,
});

let next = 1000;

async function repo(
  visibility: Repo.Visibility,
  f: Fakes,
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
      ownerId: OWNER,
      tenantId: OWNER,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, name, repoId };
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

  it("deletes: 204 at once, not-found after, the saga waits for the stream's ack, then the packs go", async () => {
    // The engine's R2: three of this repository's packs, listed two at a time, and another's.
    const stored = new Set<string>();
    const packCalls: string[] = [];
    const base = fakes();
    const f: Fakes = {
      ...base,
      ports: { ...base.ports, engine: enginePacks(stored, packCalls, 2) },
    };
    const { stub, repoId } = await repo("private", f);
    const mine = `r${String(repoId)}`;
    for (const k of ["a", "b", "c"]) stored.add(`${mine}/${k}.pack`);
    stored.add("r999999/other.pack");
    f.tenant.up = false;
    const del = await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(del.status).toBe(204);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(404);
    // The saga marks the directory first, then waits: the Tenant hasn't acked the deleted event.
    await runInDurableObject(stub, async (instance: RepoDomain) => {
      await instance.alarm();
    });
    expect(f.calls).toEqual([`markDeleting ${String(repoId)}`]);
    const wiped = (state: DurableObjectState): boolean =>
      state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE name = 'repo'")
        .toArray().length === 0;
    // The stream acks through the deleted event: the rest runs up to the packs, which wait out
    // the grace (a fetch planned just before the delete may still be reading them).
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        f.tenant.up = true;
        for (let i = 0; i < 2; i += 1) {
          // Every message due now: the saga's next look finds the grace still running.
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        }
        expect(wiped(state)).toBe(false);
        expect(packCalls).toEqual([]);
        expect(stored.size).toBe(4);
      },
    );
    // Past the grace, a page a step: list then delete, until a list comes back empty; then the
    // object is wiped. Another repository's packs stay.
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repo_deletion SET started_at = started_at - ?",
          PacksActor.PURGE_GRACE_MS,
        );
        for (let i = 0; i < 6 && !wiped(state); i += 1) {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        }
        expect(wiped(state)).toBe(true);
      },
    );
    expect([...stored]).toEqual(["r999999/other.pack"]);
    expect(packCalls).toEqual(["list", "delete", "list", "delete", "list"]);
    expect(f.calls).toEqual([
      `markDeleting ${String(repoId)}`,
      `settle delete:${String(repoId)}`,
      `unlist ${String(repoId)}`,
      `release ${String(repoId)}`,
    ]);
  });
});
