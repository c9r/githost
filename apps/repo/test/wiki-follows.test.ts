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
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { portsFromEnv } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as WikiIndexOps from "../src/wiki/wiki-index-ops.ts";
import * as WikiIndexSql from "../src/wiki/wiki-index-sql.ts";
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

/** Whose storage stopped counting, in order; and the packs each repository has. */
const gone: number[] = [];
const packs = new Map<string, string[]>();

/** What each Tenant was sent, in order. */
const sent: { readonly tenant: number; readonly body: Ingest.DeliverBody }[] =
  [];

beforeEach(() => {
  gone.length = 0;
  sent.length = 0;
  packs.clear();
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
        settle: async (_tenant, x) => {
          if (x.gone === true) gone.push(x.repoId);
        },
        // Nothing of the owner's is kept here but what it was sent: it takes it all.
        deliver: async (tenant, b) => {
          sent.push({ tenant, body: b });
          return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
        },
        audit: () => Promise.resolve(),
        unlist: () => Promise.resolve(),
      },
      engine: {
        ...real.engine,
        listPacks: async (repo, _cursor, kind) => ({
          objects:
            kind === undefined
              ? (packs.get(repo) ?? []).map((key) => ({
                  key,
                  uploaded: 0,
                  size: 1,
                }))
              : [],
          cursor: null,
        }),
        deletePacks: async (repo, keys) => {
          packs.set(
            repo,
            (packs.get(repo) ?? []).filter((k) => !keys.includes(k)),
          );
          return keys.length;
        },
      },
      wikis: {
        construct: (wikiId, body) => wikis.construct(wikiId, body),
        sync: (wikiId, s) =>
          tells
            ? wikis.sync(wikiId, s)
            : Promise.reject(new Error("not told, by this test")),
        purge: (wikiId, parentId) => wikis.purge(wikiId, parentId),
        share: (parentId, s) => wikis.share(parentId, s),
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
async function withWiki(
  visibility: Repo.Visibility,
  named?: string,
): Promise<Pair> {
  const repoId = next++;
  const name = named ?? "follows-" + String(repoId);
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

  /** Its queue run until it's done, with every wait over but the restore window's end. */
  const drain = async (repoId: number): Promise<void> => {
    for (let i = 0; i < 12; i++)
      await runInDurableObject(
        domain(repoId),
        async (instance: RepoDomain, state: DurableObjectState) => {
          const q = state.storage.sql;
          if (
            q
              .exec("SELECT 1 FROM sqlite_master WHERE name = 'actor_queue'")
              .toArray().length === 0
          )
            return;
          q.exec(
            "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type != 'repo/purge'",
          );
          q.exec(
            "UPDATE repo_deletion SET purged_at = purged_at - ?",
            PacksActor.PURGE_GRACE_MS,
          );
          await instance.alarm();
        },
      );
  };

  /** The directory's rows for both, by id. */
  const listed = async (p: Pair) =>
    (
      await env.directory
        .prepare("SELECT id, state FROM repos WHERE id IN (?, ?) ORDER BY id")
        .bind(p.repoId, p.wikiId)
        .all<{ id: number; state: string }>()
    ).results.map((r) => [r.id, r.state]);

  const exists = (repoId: number): Promise<boolean> =>
    sql(
      repoId,
      (s) =>
        s.exec("SELECT 1 FROM sqlite_master WHERE name = 'repo'").toArray()
          .length > 0,
    );

  it("is listed as deleted and as ready again with its repository", async () => {
    const p = await withWiki("private");
    expect(await listed(p)).toEqual([
      [p.repoId, "ready"],
      [p.wikiId, "ready"],
    ]);
    expect(await status(OWNER, p.repoId, "DELETE")).toBe(204);
    await drain(p.repoId);
    expect(await listed(p)).toEqual([
      [p.repoId, "deleted"],
      [p.wikiId, "deleted"],
    ]);
    expect(await status(OWNER, p.repoId, "POST", "/restore")).toBe(200);
    await drain(p.repoId);
    expect(await listed(p)).toEqual([
      [p.repoId, "ready"],
      [p.wikiId, "ready"],
    ]);
  });

  it("is purged with its repository: its packs, its object and its name", async () => {
    const p = await withWiki("private");
    const key = (id: number): string => `r${String(id)}/a.pack`;
    for (const id of [p.repoId, p.wikiId])
      packs.set("r" + String(id), [key(id)]);
    const name = "follows-" + String(p.repoId);
    expect(await status(OWNER, p.repoId, "DELETE")).toBe(204);
    await drain(p.repoId);
    // Deleted, not purged: the wiki keeps everything, as its repository does.
    await drain(p.wikiId);
    expect(await exists(p.wikiId)).toBe(true);
    expect(packs.get("r" + String(p.wikiId))).toEqual([key(p.wikiId)]);
    // As a make that died before the repository wrote down which its wiki is: the directory knows.
    await sql(p.repoId, (s) => {
      s.exec("UPDATE repo SET wiki_id = NULL");
    });
    expect(await status(OWNER, p.repoId, "POST", "/purge", {})).toBe(202);
    await drain(p.repoId);
    await drain(p.wikiId);
    expect(await exists(p.repoId)).toBe(false);
    expect(await exists(p.wikiId)).toBe(false);
    expect(await status(OWNER, p.repoId)).toBe(404);
    expect(await status(OWNER, p.wikiId)).toBe(404);
    expect([...packs.values()]).toEqual([[], []]);
    expect(gone.toSorted((a, b) => a - b)).toEqual([p.repoId, p.wikiId]);
    expect(await listed(p)).toEqual([]);
    // A new repository by the name has a wiki of its own.
    const again = await withWiki("private", name);
    expect(again.wikiId).not.toBe(p.wikiId);
    expect(await status(OWNER, again.wikiId)).toBe(200);
  });

  it("is purged with its repository though it was deleted by itself, its own window still open", async () => {
    const p = await withWiki("private");
    // As a wiki deleted when one could be: its own deletion row, restorable for a long time yet.
    await sql(p.wikiId, (s) => {
      s.exec(
        "INSERT INTO repo_deletion (repo_id, started_at, restorable_until, by_id, last_seq) VALUES (?, 1, ?, NULL, 0)",
        p.wikiId,
        Date.now() + 90 * 86_400_000,
      );
    });
    expect(await status(OWNER, p.repoId, "DELETE")).toBe(204);
    await drain(p.repoId);
    expect(await status(OWNER, p.repoId, "POST", "/purge", {})).toBe(202);
    await drain(p.repoId);
    await drain(p.wikiId);
    expect(await exists(p.wikiId)).toBe(false);
    // Told again, as by a step that ran twice: it's gone, which the repository takes as done.
    await wikiPort(env).purge(p.wikiId, p.repoId);
  });

  it("a purge is taken from its own repository only", async () => {
    const p = await withWiki("private");
    const purge = async (who: Sub, iss: "auth" | "repo", parentId: number) => {
      const res = await domain(p.wikiId).fetch("https://repo/wiki/purge", {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss,
              key:
                iss === "repo" ? TEST_KEYS.repoPrivate : TEST_KEYS.authPrivate,
              sub: who,
            })),
          "content-type": "application/json",
        },
        body: JSON.stringify({ parentId }),
      });
      await res.body?.cancel();
      return res.status;
    };
    const between: Sub = { kind: "service", purpose: "wiki", anonymous: true };
    expect([401, 403]).toContain(await purge(OWNER, "auth", p.repoId));
    expect(await purge(between, "repo", p.repoId + 1000)).toBe(422);
    expect(await status(OWNER, p.wikiId)).toBe(200);
  });
});

describe("a wiki's pages on their way to the payer's Tenant (#442)", () => {
  const indexed = (
    p: Pair,
    f: (s: DurableObjectState["storage"]["sql"]) => void,
  ): Promise<void> => sql(p.wikiId, f);
  const page = (path: string, body: string) => ({
    path,
    blob: body.length.toString(16).padStart(40, "0"),
    title: path.replace(/\.md$/, ""),
    body,
  });

  /** The wiki hands over what it has, and its repository sends what it recorded. */
  async function pass(p: Pair): Promise<void> {
    await runInDurableObject(domain(p.wikiId), async (i: RepoDomain) => {
      const c = i.initContext();
      if (c === undefined) throw new Error("no wiki");
      await WikiIndexOps.share(c);
    });
    await runInDurableObject(domain(p.repoId), async (i: RepoDomain) => {
      const c = i.initContext();
      if (c === undefined) throw new Error("no repository");
      await ReplicationOps.fanoutQueued(c);
    });
  }

  /** Each wiki page event sent, as "tenant stream +path: text" or "tenant stream -path". */
  const pages = (): string[] =>
    sent.flatMap(({ tenant, body }) =>
      body.events.flatMap((e) => {
        const to = `${String(tenant)} r${String(body.stream.id)} `;
        if (!("type" in e)) return [];
        if (e.type === "wiki/page") return [`${to}+${e.path}: ${e.text}`];
        return e.type === "wiki/page-removed" ? [`${to}-${e.path}`] : [];
      }),
    );

  it("go in their repository's stream, and all of them again to a new payer, never to the old one", async () => {
    const p = await withWiki("private");
    await indexed(p, (s) => {
      WikiIndexSql.insertPage(s, page("Home.md", "Deploying the site"));
      WikiIndexSql.insertPage(s, page("Old.md", "Old words"));
    });
    await pass(p);
    const from = `11 r${String(p.repoId)} `;
    expect(pages()).toEqual([
      from + "+Home.md: Deploying the site",
      from + "+Old.md: Old words",
    ]);

    sent.length = 0;
    await indexed(p, (s) => {
      WikiIndexSql.deletePages(s, ["Old.md"]);
    });
    await pass(p);
    expect(pages()).toEqual([from + "-Old.md"]);

    sent.length = 0;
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
    // The wiki learns whose it is at its next request, as ever.
    expect(await status(OTHER, p.wikiId)).toBe(200);
    await pass(p);
    expect(pages()).toEqual([
      `12 r${String(p.repoId)} +Home.md: Deploying the site`,
    ]);
    const last = sent
      .filter((x) => x.tenant === OWNER.id)
      .flatMap((x) => x.body.events)
      .at(-1);
    expect(last).toMatchObject({ type: "repo/removed", repoId: p.repoId });
  });

  it("are taken from its own wiki only", async () => {
    const p = await withWiki("private");
    const other = await withWiki("public");
    await expect(
      wikiPort(env).share(p.repoId, {
        wikiId: other.wikiId,
        pages: [{ path: "Home.md", page: null }],
      }),
    ).rejects.toThrow("this isn't that wiki's repository");
    await pass(p);
    expect(pages()).toEqual([]);
    // Nor from anyone who isn't githost's own code, its owner included.
    expect(CLOSED.concat(403)).toContain(
      await status(OWNER, p.repoId, "POST", "/wiki/shared", {
        wikiId: p.wikiId,
        pages: [],
      }),
    );
  });
});
