// A wiki is read and changed by whoever may read and change its repository, at every moment
// (wiki-ops.ts follow): real repository and wiki objects, their own calls between them, and the audit
// log's triggers. Told nothing unless a test says so, so what holds is what the wiki asks for itself.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type { Principal, Sub } from "@githost/lib/claims";
import { beforeEach, describe, expect, it } from "vitest";
import { portsFromEnv } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { wikiPort } from "../src/wiki/wiki-port.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const user = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const OWNER = user(11, "acme");
const OTHER = user(12, "other");
const HELPER = user(13, "helper");

let next = 8100;

/** The roles the owner's Tenant gives, by repository and account. */
const roles = new Map<string, "read" | "write" | "admin">();
const roleKey = (repoId: number, accountId: number): string =>
  `${String(repoId)}:${String(accountId)}`;

/** Whether the repository tells its wiki, and whether the wiki can ask it. */
let tells = false;
let answers = true;

beforeEach(() => {
  roles.clear();
  tells = false;
  answers = true;
});

const domain = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

function sql<T>(
  repoId: number,
  f: (s: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) => f(state.storage.sql),
  );
}

/** The Worker's own ports, but the Tenant's roles and reservations, and what passes to and from a wiki. */
async function wire(repoId: number): Promise<void> {
  await runInDurableObject(domain(repoId), (instance: RepoDomain) => {
    const real = portsFromEnv(env);
    const wikis = wikiPort(env);
    instance.ports = {
      ...real,
      tenant: {
        ...real.tenant,
        role: async (_tenant, q) => ({
          role: roles.get(roleKey(q.repoId, q.accountId)) ?? null,
          inside: false,
          epoch: 1,
          refs: [],
          paths: [],
          countsAs: null,
          cappedBy: null,
          grantVersion: null,
          stopped: null,
          teams: [],
          grant: null,
        }),
        reserve: async () => ({ ok: true, reservationId: "r" }),
        settle: () => Promise.resolve(),
      },
      wikis: {
        construct: (wikiId, body) => wikis.construct(wikiId, body),
        sync: (wikiId, s) =>
          tells
            ? wikis.sync(wikiId, s)
            : Promise.reject(new Error("not told, by this test")),
        state: (parentId) =>
          answers
            ? wikis.state(parentId)
            : Promise.reject(new Error("no answer, by this test")),
      },
    };
    instance.context = undefined;
  });
}

async function call(
  who: Sub | null,
  repoId: number,
  method: string,
  path: string,
  body?: unknown,
  iss: "auth" | "api" = "auth",
): Promise<Response> {
  return domain(repoId).fetch("https://repo" + path, {
    method,
    headers: {
      ...(who === null
        ? {}
        : {
            authorization:
              "Bearer " +
              (await testSeal({
                iss,
                key:
                  iss === "api" ? TEST_KEYS.apiPrivate : TEST_KEYS.authPrivate,
                sub: who,
              })),
          }),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function status(
  who: Sub | null,
  repoId: number,
  method = "GET",
  path = "/",
  body?: unknown,
): Promise<number> {
  const res = await call(who, repoId, method, path, body);
  await res.body?.cancel();
  return res.status;
}

interface Pair {
  readonly repoId: number;
  readonly wikiId: number;
}

/** A repository of acme's with a wiki, both wired. */
async function withWiki(visibility: Repo.Visibility): Promise<Pair> {
  const repoId = next++;
  const name = "follows-" + String(repoId);
  await addRepo(env.directory, {
    ownerId: OWNER.id,
    owner: "acme",
    repoId,
    name,
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await domain(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + construct },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER.id,
      tenantId: OWNER.id,
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await made.body?.cancel();
  await wire(repoId);
  const res = await call(OWNER, repoId, "POST", "/wiki", {});
  expect(res.status).toBe(200);
  const { wikiId } = await res.json<{ wikiId: number }>();
  next = Math.max(next, wikiId + 1);
  await wire(wikiId);
  return { repoId, wikiId };
}

const edit = (p: Pair, body: Repo.Edit): Promise<number> =>
  status(OWNER, p.repoId, "PATCH", "/", body);

/** The wiki's row, as it's stored: nothing asked. */
const stored = (p: Pair) =>
  sql(p.wikiId, (s) =>
    s
      .exec<{ visibility: string; owner: number; state: string }>(
        "SELECT visibility, owner_id AS owner, state FROM repo",
      )
      .one(),
  );

const CLOSED = [401, 404];

describe("a wiki follows its repository", () => {
  it("made private: a stranger is out on the next read, having been told nothing", async () => {
    const p = await withWiki("public");
    expect(await status(null, p.wikiId)).toBe(200);
    expect(await status(OTHER, p.wikiId)).toBe(200);
    expect(await edit(p, { visibility: "private" })).toBe(200);
    expect((await stored(p)).visibility).toBe("public");
    expect(CLOSED).toContain(await status(null, p.wikiId));
    expect(await status(OTHER, p.wikiId)).toBe(404);
    expect(await status(OWNER, p.wikiId)).toBe(200);
    expect((await stored(p)).visibility).toBe("private");
  });

  it("made public: anyone reads it", async () => {
    const p = await withWiki("private");
    expect(CLOSED).toContain(await status(null, p.wikiId));
    expect(await edit(p, { visibility: "public" })).toBe(200);
    expect(await status(null, p.wikiId)).toBe(200);
    expect(await status(OTHER, p.wikiId)).toBe(200);
  });

  it("transferred: the new owner's, and no longer the old one's", async () => {
    const p = await withWiki("private");
    // The new owner's account, in the directory.
    await addRepo(env.directory, {
      ownerId: OTHER.id,
      owner: "other",
      repoId: next++,
      name: "theirs-" + String(next),
    });
    const moved = await call(
      { kind: "service", purpose: "transfer", for: OWNER.id },
      p.repoId,
      "POST",
      "/transfer",
      {
        from: OWNER.id,
        to: OTHER.id,
        toTenant: OTHER.id,
        generation: 5,
        reason: "user",
      },
      "api",
    );
    expect(moved.status).toBe(200);
    await moved.body?.cancel();
    expect(await status(OWNER, p.wikiId)).toBe(404);
    expect(await status(OTHER, p.wikiId)).toBe(200);
    expect((await stored(p)).owner).toBe(OTHER.id);
  });

  it("deleted: no one's; brought back: there again, for whoever it was", async () => {
    const p = await withWiki("private");
    expect(await status(OWNER, p.repoId, "DELETE")).toBe(204);
    expect(await status(OWNER, p.wikiId)).toBe(404);
    expect((await stored(p)).state).toBe("deleted");
    // The delete's parts done, so it can come back.
    await sql(p.repoId, (s) => {
      s.exec("UPDATE repo_deletion SET marked = 1, drained = 1, uncounted = 1");
    });
    expect(await status(OWNER, p.repoId, "POST", "/restore")).toBe(200);
    expect(await status(OWNER, p.wikiId)).toBe(200);
    expect(await status(OTHER, p.wikiId)).toBe(404);
  });

  it("gone for good: not found, whatever the wiki's row says", async () => {
    const p = await withWiki("public");
    await runInDurableObject(
      domain(p.repoId),
      async (instance: RepoDomain, state: DurableObjectState) => {
        await state.storage.deleteAll();
        instance.context = undefined;
        instance.schema.forget();
      },
    );
    expect((await stored(p)).visibility).toBe("public");
    expect(await status(null, p.wikiId)).toBe(404);
    expect(await status(OWNER, p.wikiId)).toBe(404);
  });

  it("recovered to an earlier version: what it is now, not the highest version seen", async () => {
    const p = await withWiki("private");
    expect(await edit(p, { visibility: "public" })).toBe(200);
    expect(await status(null, p.wikiId)).toBe(200);
    // Its row as a point-in-time recovery leaves it: the earlier version, and private.
    expect(await edit(p, { visibility: "private" })).toBe(200);
    await sql(p.repoId, (s) => s.exec("UPDATE repo SET version = 1").toArray());
    expect(CLOSED).toContain(await status(null, p.wikiId));
  });

  it("a removed collaborator loses a private wiki, and can't write to it", async () => {
    const p = await withWiki("private");
    roles.set(roleKey(p.repoId, HELPER.id), "write");
    expect(await status(HELPER, p.wikiId)).toBe(200);
    roles.clear();
    // What the Tenant does when a role changes, to every repository it answered (reach-askers-ops.ts).
    const forget = await domain(p.wikiId).fetch("https://repo/roles/forget", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: { kind: "service", purpose: "roles", anonymous: true },
          })),
      },
    });
    expect(forget.status).toBe(204);
    expect(await status(HELPER, p.wikiId)).toBe(404);
    expect(
      await status(HELPER, p.wikiId, "POST", "/wiki/pages", {
        page: "Home",
        content: "x",
        base: null,
      }),
    ).toBe(404);
  });

  it("its repository can't be asked: closed to everyone, a public one too", async () => {
    const p = await withWiki("public");
    answers = false;
    expect(await status(null, p.wikiId)).toBe(503);
    expect(await status(OWNER, p.wikiId)).toBe(503);
    answers = true;
    expect(await status(null, p.wikiId)).toBe(200);
  });

  it("told: the row changes with no one asking, in the audit log's terms", async () => {
    const p = await withWiki("private");
    tells = true;
    expect(await edit(p, { visibility: "public" })).toBe(200);
    for (const visibility of ["public", "private"] as const) {
      if (visibility === "private")
        expect(await edit(p, { visibility })).toBe(200);
      await runInDurableObject(
        domain(p.repoId),
        async (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type = 'wiki/sync'",
          );
          await instance.alarm();
        },
      );
      expect((await stored(p)).visibility).toBe(visibility);
    }
  });

  it("isn't changed, deleted or transferred by itself", async () => {
    const p = await withWiki("private");
    expect(
      await status(OWNER, p.wikiId, "PATCH", "/", { visibility: "public" }),
    ).toBe(422);
    expect(await status(OWNER, p.wikiId, "PATCH", "/", { name: "mine" })).toBe(
      422,
    );
    expect(await status(OWNER, p.wikiId, "DELETE")).toBe(422);
    expect(await status(OWNER, p.wikiId, "POST", "/purge")).toBe(404);
    const moved = await call(
      { kind: "service", purpose: "transfer", for: OWNER.id },
      p.wikiId,
      "POST",
      "/transfer",
      {
        from: OWNER.id,
        to: OTHER.id,
        toTenant: OTHER.id,
        generation: 5,
        reason: "user",
      },
      "api",
    );
    expect(moved.status).toBe(422);
    await moved.body?.cancel();
    // A stranger learns nothing from trying.
    expect(
      await status(OTHER, p.wikiId, "PATCH", "/", { visibility: "public" }),
    ).toBe(404);
    expect(CLOSED).toContain(await status(null, p.wikiId));
  });
});
