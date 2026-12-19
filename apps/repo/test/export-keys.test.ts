// A repository's keys through its export and restore (program#364; export-keys.ts, keys-export.ts): out by
// login with their boxes as sealed, back into the repository restored from that export under its own owner,
// each box under the id it was sealed under, which the restore's manifest says and the rows sent don't.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import type * as KeyPlace from "@githost/lib/key-place";
import { describe, expect, it } from "vitest";
import { openBox } from "@githost/lib/sealed-box";
import * as Codespaces from "../src/codespaces/codespaces.ts";
import type { Manifest } from "../src/export/export.ts";
import type * as Keys from "../src/keys/keys.ts";
import type { KeysDomain } from "../src/keys/keys-domain.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER_ID = 21;
const OTHER_ID = 22;
const AGENT_ID = 2 ** 40 + 2101;
const GONE_AGENT_ID = 2 ** 40 + 2102;
const WHERE: KeyPlace.Place = {
  hosts: ["api.example.com"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: [{ name: "me", method: "GET", path: "/me" }],
};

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
const OWNER = user(OWNER_ID, "kacme");
const OTHER = user(OTHER_ID, "kother");

let next = 7600;

const domain = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
const keysOf = (repoId: number): DurableObjectStub<KeysDomain> =>
  env.KeysDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<KeysDomain>;

async function repository(
  owner: Principal = OWNER,
): Promise<{ name: string; repoId: number }> {
  const repoId = next++;
  const name = "keys-export-" + String(repoId);
  await addRepo(env.directory, {
    ownerId: owner.id,
    owner: owner.login,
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
      ownerId: owner.id,
      tenantId: owner.id,
      name,
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  return { name, repoId };
}

/** api's claim for a site administrator, as it signs one once auth has said they are. */
const operatorClaim = (id: number): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "admin", for: id },
  });

/** api's claim for the instance's own restore, acting for the account `id`: the only one a restore takes. */
const restoreClaim = (id: number): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "instance-restore", for: id },
  });

async function exportClaim(who: Principal): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "export",
      on: await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who }),
    },
  });
}

/**
 * RepoService's /export or /restore, as api calls it. A restore is the instance's own (for `who`) unless
 * `operator` is false: then it's on the repository administrator's own seal, which a restore refuses.
 */
async function service(
  kind: "export" | "restore",
  owner: Principal,
  name: string,
  method: string,
  path: string,
  body?: unknown,
  who: Principal = owner,
  operator = false,
): Promise<Response> {
  const bytes =
    body === undefined
      ? undefined
      : new TextEncoder().encode(JSON.stringify(body));
  return handleRepoService(
    new Request(
      "https://repo/" + kind + "/" + owner.login + "/" + name + path,
      {
        method,
        headers: {
          authorization:
            "Bearer " +
            (await (kind === "restore" && operator
              ? restoreClaim(who.id)
              : operator
                ? operatorClaim(who.id)
                : exportClaim(who))),
          ...(bytes === undefined
            ? {}
            : { "content-length": String(bytes.length) }),
        },
        ...(bytes === undefined ? {} : { body: bytes }),
      },
    ),
    env,
  );
}

async function body<T>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return res.json<T>();
}

const actorFor = (id: number): Audit.Actor => ({
  by: { kind: "user", id, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "kacme",
});

/** A key saved in `repoId` as Repo saves one, given to workflows, to an agent here and to one gone, and used. */
async function keyIn(repoId: number): Promise<void> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "keys", for: OWNER_ID },
  });
  const res = await keysOf(repoId).fetch("https://keys.local/keys", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      tenantId: OWNER_ID,
      generation: 0,
      actor: actorFor(OWNER_ID),
      name: "SITE_TOKEN",
      about: "",
      value: "made-up-" + "k".repeat(32),
      where: WHERE,
      workflows: true,
    }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  await runInDurableObject(
    keysOf(repoId),
    (_: KeysDomain, state: DurableObjectState) => {
      AuditSql.act(
        state.storage,
        { actor: actorFor(OWNER_ID), now: 1, homes: [OWNER_ID] },
        () => {
          for (const agent of [AGENT_ID, GONE_AGENT_ID])
            state.storage.sql.exec(
              "INSERT INTO keys_users (number, agent_id, from_id, owner_id, given_by, given_at, until, may_pass_on) VALUES (1, ?, 0, ?, ?, 5, NULL, 0)",
              agent,
              OWNER_ID,
              OWNER_ID,
            );
        },
      );
      state.storage.sql.exec(
        "INSERT INTO keys_used (number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why) VALUES (1, 'agent', ?, 0, 'api.example.com', 'GET', 3, 0, 9, 9, NULL), (1, 'job', 77, 0, 'api.example.com', 'GET', 1, 0, 8, 8, NULL)",
        AGENT_ID,
      );
    },
  );
}

let directoryReady: Promise<void> | undefined;
function directory(): Promise<void> {
  directoryReady ??= (async () => {
    await addAccount(env.directory, { id: OWNER_ID, login: "kacme" });
    await addAccount(env.directory, { id: OTHER_ID, login: "kother" });
    await addAccount(env.directory, { id: AGENT_ID, login: "kbot" });
    await env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'kbot', 'kbot')",
      )
      .bind(AGENT_ID, OWNER_ID)
      .run();
  })();
  return directoryReady;
}

type Page<T> = { rows: T[]; next: string | null };
type Restored = Keys.RestoredAnswer & { dropped: string[] };

/** An export of a repository with a key, its keys read by login. */
async function exported() {
  await directory();
  const src = await repository();
  await keyIn(src.repoId);
  const m = await body<Manifest>(
    await service("export", OWNER, src.name, "POST", ""),
    201,
  );
  const part = <T>(p: string) =>
    service("export", OWNER, src.name, "GET", `/${m.id}/keys/${p}`).then((r) =>
      body<T>(r),
    );
  return {
    src,
    m,
    keys: await part<Keys.ExportedKeys<string | null>>("keys"),
    users: await part<Page<Keys.ExportedUser<string | null>>>("users"),
    used: await part<Page<Keys.ExportedUse<string | null>>>("used"),
  };
}

async function restoreInto(
  owner: Principal,
  out: Awaited<ReturnType<typeof exported>>,
) {
  const dst = await repository(owner);
  const { id } = await body<{ id: string }>(
    await service(
      "restore",
      owner,
      dst.name,
      "POST",
      "",
      { manifest: out.m },
      owner,
      true,
    ),
    201,
  );
  const send = (p: string, rows: unknown) =>
    service(
      "restore",
      owner,
      dst.name,
      "POST",
      `/${id}/keys/${p}`,
      { rows },
      owner,
      true,
    );
  return { dst, id, send };
}

const sealedIn = (repoId: number) =>
  runInDurableObject(
    keysOf(repoId),
    (_: KeysDomain, state: DurableObjectState) =>
      // Never written, it has no tables yet.
      state.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE name = 'keys_saved'")
        .toArray().length === 0
        ? []
        : state.storage.sql
            .exec<{ number: number; sealed: string | null }>(
              "SELECT number, sealed_as AS sealed FROM keys_saved",
            )
            .toArray(),
  );

describe("a repository's keys in its export and restore (program#364)", () => {
  it("go out by login, their boxes as sealed, and come back into the repository restored from them", async () => {
    const out = await exported();
    const [key] = out.keys.keys;
    expect(key).toMatchObject({
      number: 1,
      name: "SITE_TOKEN",
      savedBy: "kacme",
      restored: false,
      workflows: { givenBy: "kacme" },
    });
    expect(key?.box).toMatch(/^b1\./);
    // The agent gone from the directory has no login: it goes out as null, and is dropped at the restore.
    expect(new Set(out.users.rows.map((u) => u.agent))).toEqual(
      new Set([null, "kacme/kbot"]),
    );
    expect(out.used.rows).toMatchObject([
      { by: { kind: "agent", id: "kacme/kbot" }, sent: 3 },
      { by: { kind: "job", id: 77 }, sent: 1 },
    ]);

    const { dst, send } = await restoreInto(OWNER, out);
    // A row can't name where its box was sealed: the restore's manifest does.
    expect(
      await body<Restored>(
        await send(
          "keys",
          out.keys.keys.map((k) => ({ ...k, source: 999, sealedAs: "r999.1" })),
        ),
      ),
    ).toEqual({ restored: 1, skipped: 0, dropped: [] });
    expect(await sealedIn(dst.repoId)).toEqual([
      { number: 1, sealed: "r" + String(out.src.repoId) + ".1" },
    ]);
    expect(await body<Restored>(await send("users", out.users.rows))).toEqual({
      restored: 1,
      skipped: 1,
      dropped: ["(an agent with no login)"],
    });
    expect(await body<Restored>(await send("used", out.used.rows))).toEqual({
      restored: 2,
      skipped: 0,
      dropped: [],
    });
    const given = await runInDurableObject(
      keysOf(dst.repoId),
      (_: KeysDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ agent: number; by: number }>(
            "SELECT agent_id AS agent, given_by AS by FROM keys_users",
          )
          .toArray(),
    );
    expect(given).toEqual([{ agent: AGENT_ID, by: OWNER_ID }]);
  });

  it("leave out a key its export says a person saved when an agent did, by who saved it", async () => {
    const out = await exported();
    const { dst, send } = await restoreInto(OWNER, out);
    // A hand-edited export: the key names the agent as its saver, yet says no agent saved it.
    const forged = out.keys.keys.map((k) => ({
      ...k,
      savedBy: "kacme/kbot",
      byAgent: false,
    }));
    expect(await body<Restored>(await send("keys", forged))).toEqual({
      restored: 0,
      skipped: 1,
      dropped: [],
    });
    expect(await sealedIn(dst.repoId)).toEqual([]);
  });

  it("come back only under the owner the export's repository had", async () => {
    const out = await exported();
    const { dst, send } = await restoreInto(OTHER, out);
    const refused = await send("keys", out.keys.keys);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "keys-elsewhere" });
    expect(await sealedIn(dst.repoId)).toEqual([]);
  });

  it("are the export's and restore's administrator's alone", async () => {
    const out = await exported();
    expect(
      (
        await service(
          "export",
          OWNER,
          out.src.name,
          "GET",
          `/${out.m.id}/keys/keys`,
          undefined,
          OTHER,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await service(
          "export",
          OWNER,
          out.src.name,
          "GET",
          `/${out.m.id}/keys/other`,
        )
      ).status,
    ).toBe(404);
    const { send } = await restoreInto(OWNER, out);
    expect((await send("other", [])).status).toBe(404);
  });
});

describe("a repository's Codespaces secrets in its export and restore", () => {
  /** The keys object's codespaces routes, as Repo or api calls them. */
  async function secrets(
    repoId: number,
    iss: "repo" | "api",
    purpose: string,
    method: string,
    path: string,
    json?: unknown,
    object = "r" + String(repoId),
  ): Promise<Response> {
    const token = await testSeal({
      iss,
      key: iss === "repo" ? TEST_KEYS.repoPrivate : TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose, for: OWNER_ID },
    });
    return env.KeysDomain.getByName(object).fetch(
      "https://keys.local/codespaces" + path,
      {
        method,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      },
    );
  }
  const PLAIN = "made-up-plain-value";
  const HELD = "made-up-held-value";
  const set = (repoId: number, name: string, json: unknown) =>
    secrets(repoId, "repo", "codespaces", "PUT", "/secrets/" + name, json);
  const start = async (repoId: number) =>
    (
      await body<Codespaces.StartAnswer>(
        await secrets(repoId, "api", "codespaces-start", "POST", "/start", {
          repoId,
          private: false,
          agentId: AGENT_ID,
        }),
      )
    ).secrets;
  const use = async (repoId: number, name: string) =>
    await body<Codespaces.UseAnswer>(
      await secrets(repoId, "api", "codespaces-start", "POST", "/use", {
        repoId,
        private: false,
        agentId: AGENT_ID,
        name,
      }),
    );

  async function secretsOut() {
    await directory();
    const src = await repository();
    for (const [name, value, place] of [
      ["PLAIN", PLAIN, undefined],
      ["HELD", HELD, WHERE],
    ] as const)
      expect(
        (
          await set(src.repoId, name, {
            by: OWNER_ID,
            value: { value },
            ...(place === undefined ? {} : { place }),
          })
        ).status,
      ).toBe(201);
    const m = await body<Manifest>(
      await service("export", OWNER, src.name, "POST", ""),
      201,
    );
    const page = await body<Codespaces.ExportedSecrets<string | null>>(
      await service("export", OWNER, src.name, "GET", `/${m.id}/keys/secrets`),
    );
    return { src, m, page };
  }

  async function into(
    owner: Principal,
    out: Awaited<ReturnType<typeof secretsOut>>,
    operator = true,
  ) {
    const dst = await repository(owner);
    const { id } = await body<{ id: string }>(
      await service(
        "restore",
        owner,
        dst.name,
        "POST",
        "",
        { manifest: out.m },
        owner,
        operator,
      ),
      201,
    );
    const send = (rows: unknown) =>
      service(
        "restore",
        owner,
        dst.name,
        "POST",
        `/${id}/keys/secrets`,
        { rows },
        owner,
        operator,
      );
    return { dst, send };
  }

  it("go out sealed and come back opening as the exported repository's, until they're set again", async () => {
    const out = await secretsOut();
    expect(out.page).toMatchObject({
      rows: [
        { name: "HELD", updatedBy: "kacme", place: WHERE, sealedAs: null },
        { name: "PLAIN", updatedBy: "kacme", place: null, sealedAs: null },
      ],
      next: null,
    });
    expect(JSON.stringify(out.page)).not.toContain("made-up-");

    const { dst, send } = await into(OWNER, out);
    const { rows } = out.page;
    const done = { restored: 2, skipped: 0, dropped: [] };
    expect(await body<Restored>(await send(rows))).toEqual(done);
    // A restore retried replaces what it brought.
    expect(await body<Restored>(await send(rows))).toEqual(done);

    const from = Codespaces.scopeName({
      kind: "repository",
      repoId: out.src.repoId,
    });
    const open = (scope: string, name: string, box: string) =>
      openBox(
        TEST_KEYS.boxPrivate,
        "codespace-secret " + scope + " " + name,
        box,
      );
    const [held, plain] = await start(dst.repoId);
    expect(held).toMatchObject({ name: "HELD", box: null, place: WHERE });
    expect(plain).toMatchObject({ name: "PLAIN", sealedAs: from });
    expect(await open(from, "PLAIN", plain?.box ?? "")).toBe(PLAIN);
    const used = await use(dst.repoId, "HELD");
    if (!used.may) throw new Error(used.message);
    expect(used.sealedAs).toBe(from);
    expect(await open(from, "HELD", used.box)).toBe(HELD);

    // Set again: sealed for this repository, and a restore's no longer.
    await set(dst.repoId, "PLAIN", { by: OWNER_ID, value: { value: "new" } });
    const again = (await start(dst.repoId)).find((s) => s.name === "PLAIN");
    expect(again?.sealedAs).toBeUndefined();
    expect(
      await open("r" + String(dst.repoId), "PLAIN", again?.box ?? ""),
    ).toBe("new");
    // So the restore no longer replaces it, and leaves everything else as it is too.
    const refused = await send(rows);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "secrets-here" });
  });

  it("come back in the instance's restore, and a repository administrator's own restore is refused before any", async () => {
    const out = await secretsOut();
    const dst = await repository(OWNER);
    const refused = await service(
      "restore",
      OWNER,
      dst.name,
      "POST",
      "",
      { manifest: out.m },
      OWNER,
      false,
    );
    expect(refused.status).toBe(403);
    await refused.body?.cancel();
    expect(await start(dst.repoId)).toEqual([]);
    const { dst: into_, send } = await into(OWNER, out);
    expect(await body<Restored>(await send(out.page.rows))).toEqual({
      restored: 2,
      skipped: 0,
      dropped: [],
    });
    expect((await start(into_.repoId)).length).toBe(2);
  });

  it("come back a second time, from the export of a repository that was itself restored", async () => {
    const out = await secretsOut();
    const first = await into(OWNER, out);
    await body<Restored>(await first.send(out.page.rows));
    const m = await body<Manifest>(
      await service("export", OWNER, first.dst.name, "POST", ""),
      201,
    );
    const page = await body<Codespaces.ExportedSecrets<string | null>>(
      await service(
        "export",
        OWNER,
        first.dst.name,
        "GET",
        `/${m.id}/keys/secrets`,
      ),
    );
    const from = "r" + String(out.src.repoId);
    expect(page.rows.map((r) => r.sealedAs)).toEqual([from, from]);
    const second = await into(OWNER, { src: first.dst, m, page });
    expect(await body<Restored>(await second.send(page.rows))).toEqual({
      restored: 2,
      skipped: 0,
      dropped: [],
    });
    const used = await use(second.dst.repoId, "HELD");
    if (!used.may) throw new Error(used.message);
    expect(used.sealedAs).toBe(from);
    expect(
      await openBox(
        TEST_KEYS.boxPrivate,
        "codespace-secret " + from + " HELD",
        used.box,
      ),
    ).toBe(HELD);
    // Only a repository's own level: an account's secrets are in no backup.
    expect(
      (
        await second.send(
          page.rows.map((r) => ({ ...r, sealedAs: "a" + String(OWNER_ID) })),
        )
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("come back only under the owner the export's repository had", async () => {
    const out = await secretsOut();
    const { dst, send } = await into(OTHER, out);
    const refused = await send(out.page.rows);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "keys-elsewhere" });
    expect(await start(dst.repoId)).toEqual([]);
  });

  it("are a repository's alone: an account's never leave, and no other claim reads a box", async () => {
    const { repoId } = await repository();
    const account = "a" + String(OWNER_ID);
    for (const [iss, purpose, object] of [
      ["repo", "keys-export", account],
      ["repo", "codespaces", undefined],
      ["api", "codespaces-start", undefined],
    ] as const)
      expect([401, 403]).toContain(
        (
          await secrets(
            repoId,
            iss,
            purpose,
            "GET",
            "/export",
            undefined,
            object,
          )
        ).status,
      );
    // And the export's own claim reads nothing else here.
    expect([401, 403]).toContain(
      (await secrets(repoId, "repo", "keys-export", "GET", "/secrets")).status,
    );
  });
});
