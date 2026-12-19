// Repo's /codespaces front (codespaces-repo-http.ts), with a real Repo and its keys object: one secret by
// name through the routes as the REST API reaches them (route-guard's matchPath on `:name`), the names a
// repository doesn't keep, and may-write, which decides whether an agent's start gets this repository's.
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { addAccount, placeRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { sealValue } from "../src/ci/secret-seal.ts";

const OWNER = 11;
const STRANGER = 99;
const WRITER = 77;
/** An agent of OWNER's (agent ids are 2^40 and up), and one of STRANGER's. */
const AGENT = 2 ** 40 + 11;
const STRANGERS_AGENT = 2 ** 40 + 99;
let next = 0;

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function repository(): Promise<number> {
  const repoId = 8800 + next++;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "codespaces-" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await tenantHolds(repoId);
  return repoId;
}

/** A service's own seal, for the Tenant's construct and replication routes. */
const service = async (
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
  "Content-Type": "application/json",
});

/** A Tenant's route, on auth's or repo's own seal, which must succeed. */
async function atTenant(
  tenantId: number,
  path: string,
  iss: "auth" | "repo",
  purpose: string,
  body: unknown,
): Promise<void> {
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method: "POST",
      headers: await service(iss, purpose),
      body: JSON.stringify(body),
    },
  );
  expect(res.status, path + ": " + (await res.text())).toBeLessThan(300);
}

/** An agent at its home, its owner's Tenant, as auth's account stream delivers it: the account, then its grant. */
async function addAgent(id: number, ownerId: number): Promise<void> {
  await addAccount(env.directory, {
    id: ownerId,
    login: "u" + String(ownerId),
  });
  await env.directory
    .prepare(
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind(id, ownerId, "a" + String(id), "a" + String(id))
    .run();
  await atTenant(ownerId, "/replication/deliver", "auth", "replication", {
    stream: { kind: "account", id },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "a" + String(id),
        kind: "Bot",
        ownerId,
        name: "",
      },
      {
        type: "account/grant",
        seq: 2,
        at: 0,
        accountId: id,
        version: 0,
        grant: {
          scopes: { contents: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          makesRepos: false,
        },
        stopped: null,
      },
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain: [ownerId] },
    ],
  });
}

/** OWNER's and STRANGER's Tenants, each with its agent, made once; OWNER's holds `repoId` (ci-secrets.test's withReader). */
let tenantsMade = false;
async function tenantHolds(repoId: number): Promise<void> {
  const tenant = env.TenantDomain.getByName("t" + String(OWNER));
  if (!tenantsMade) {
    for (const [tenantId, agentId] of [
      [OWNER, AGENT],
      [STRANGER, STRANGERS_AGENT],
    ] as const) {
      await atTenant(tenantId, "/", "auth", "construct", {
        tenantId,
        kind: "User",
        firstOwner: null,
      });
      await addAgent(agentId, tenantId);
    }
    tenantsMade = true;
  }
  await placeRepo(env.directory, repoId, OWNER);
  const delivered = await tenant.fetch(
    "https://tenant.local/replication/deliver",
    {
      method: "POST",
      headers: await service("repo", "replication"),
      body: JSON.stringify({
        stream: { kind: "repo", id: repoId },
        events: [
          {
            type: "repo/created",
            seq: 1,
            at: 0,
            repoId,
            name: "codespaces-" + String(repoId),
            ownerId: OWNER,
            visibility: "public",
          },
        ],
      }),
    },
  );
  expect(delivered.status).toBeLessThan(300);
  // Owning an agent gives it no role (reach-ops): OWNER gives theirs write here, as a collaborator, and
  // answers its invitation, as its person.
  const asOwner = async (path: string, body: unknown): Promise<unknown> => {
    const res = await tenant.fetch("https://tenant.local" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await person(OWNER)),
        "Content-Type": "application/json",
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, path + ": " + text).toBeLessThan(300);
    return text === "" ? null : JSON.parse(text);
  };
  const invited = await asOwner("/reach/invitations", {
    kind: "repo",
    repoId,
    inviteeId: AGENT,
    role: "write",
  });
  const inviteId: unknown = Reflect.get(Object(invited), "inviteId");
  expect(typeof inviteId).toBe("number");
  await asOwner("/reach/invitations/" + String(inviteId) + "/accept", null);
}

/** `id`, a person, joins the repository at `role`: OWNER's invitation, and their own answer. */
async function joins(repoId: number, id: number, role: string): Promise<void> {
  await addAccount(env.directory, { id, login: "u" + String(id) });
  const tenant = env.TenantDomain.getByName("t" + String(OWNER));
  const post = async (by: number, path: string, body?: unknown) => {
    const res = await tenant.fetch("https://tenant.local" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await person(by)),
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, path + ": " + text).toBeLessThan(300);
    return text;
  };
  const invited: unknown = JSON.parse(
    await post(OWNER, "/reach/invitations", {
      kind: "repo",
      repoId,
      inviteeId: id,
      role,
    }),
  );
  const inviteId: unknown = Reflect.get(Object(invited), "inviteId");
  expect(typeof inviteId).toBe("number");
  await post(id, "/reach/invitations/" + String(inviteId) + "/accept");
}

/** A person signed in, as auth seals them. */
const person = (id: number): Promise<string> =>
  testSeal({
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

/** api's claim for an agent's start. */
const start = (forId: number): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "codespaces-start", for: forId },
  });

async function call<T>(
  repoId: number,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await stub(repoId).fetch("https://repo/codespaces" + path, {
    method,
    headers: { authorization: "Bearer " + token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

/** `value` sealed to repository `r`'s Codespaces public key, as `gh secret set --app codespaces` sends it. */
async function sealed(
  r: number,
  token: string,
  value: string,
): Promise<{ encrypted_value: string; key_id: string }> {
  const k = await call<{ keyId: string; key: string }>(
    r,
    token,
    "GET",
    "/public-key",
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted_value: encrypted, key_id: k.body.keyId };
}

describe("Repo's /codespaces", () => {
  it("puts, reads and deletes one secret by its name, any case, and never answers its value", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    const put = await call(
      r,
      owner,
      "PUT",
      "/secrets/my_token",
      await sealed(r, owner, "made-up-value"),
    );
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    const got = await call<Record<string, unknown>>(
      r,
      owner,
      "GET",
      "/secrets/MY_TOKEN",
    );
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body).toMatchObject({ name: "MY_TOKEN", visibility: "all" });
    expect(JSON.stringify(got.body)).not.toContain("made-up-value");
    const again = await call(
      r,
      owner,
      "PUT",
      "/secrets/MY_TOKEN",
      await sealed(r, owner, "another-value"),
    );
    // A value in clear is never taken, as GitHub never takes one (MECHANISMS.md §9).
    expect(
      (await call(r, owner, "PUT", "/secrets/MY_TOKEN", { value: "x" })).status,
    ).toBe(422);
    expect(again.status).toBe(200);
    const list = await call<{ secrets: { name: string }[] }>(
      r,
      owner,
      "GET",
      "/secrets",
    );
    expect(list.body.secrets.map((s) => s.name)).toEqual(["MY_TOKEN"]);
    expect((await call(r, owner, "DELETE", "/secrets/my_token")).status).toBe(
      204,
    );
    expect((await call(r, owner, "GET", "/secrets/MY_TOKEN")).status).toBe(404);
  });

  it("keeps neither Claude subscription name, and refuses a bad name and anyone who can't write secrets", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    for (const name of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "remote_control_credentials_json",
      "GITHUB_TOKEN",
      "9LIVES",
    ])
      expect(
        (
          await call(
            r,
            owner,
            "PUT",
            "/secrets/" + name,
            await sealed(r, owner, "x"),
          )
        ).status,
        name,
      ).toBe(422);
    const stranger = await person(STRANGER);
    expect(
      (await call(r, stranger, "PUT", "/secrets/MINE", { value: "x" })).status,
    ).toBe(403);
    expect((await call(r, stranger, "GET", "/secrets")).status).toBe(403);
  });

  it("lets a writer see a repository's secrets, and only an administrator set or delete one", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    const writer = await person(WRITER);
    await joins(r, WRITER, "write");
    const place = (hosts: readonly string[]) => ({
      hosts,
      headers: [{ header: "authorization", how: "bearer" }],
      calls: null,
    });
    const put = (token: string, body: unknown) =>
      call(r, token, "PUT", "/secrets/DEPLOY", body);
    const held = place(["api.example.com", "b.example.com"]);
    const narrower = place(["api.example.com"]);
    expect(
      (
        await put(owner, {
          ...(await sealed(r, owner, "made-up")),
          where: held,
        })
      ).status,
    ).toBe(201);
    expect((await call(r, writer, "GET", "/secrets")).status).toBe(200);
    expect((await call(r, writer, "GET", "/public-key")).status).toBe(200);
    // Refused for who they are: the narrowing is the administrator's to make below.
    for (const body of [
      { where: narrower },
      { where: place(["other.example.net"]) },
      { where: null },
      await sealed(r, owner, "another"),
    ])
      expect((await put(writer, body)).status, JSON.stringify(body)).toBe(403);
    expect((await call(r, writer, "DELETE", "/secrets/DEPLOY")).status).toBe(
      403,
    );
    expect((await put(owner, { where: narrower })).status).toBe(200);
    for (const where of [place(["other.example.net"]), held, null]) {
      const refused = await put(owner, { where });
      expect(refused.status, JSON.stringify(where)).toBe(422);
      expect(refused.body).toMatchObject({ type: "value-needed" });
    }
    expect(
      (
        await put(owner, {
          ...(await sealed(r, owner, "made-up")),
          where: null,
        })
      ).status,
    ).toBe(200);
  });

  it("says whether an agent's start may have this repository's secrets: an agent of its owner's yes, a stranger's no", async () => {
    const r = await repository();
    const may = async (forId: number, ownerId: number): Promise<unknown> => {
      const res = await call<unknown>(
        r,
        await start(forId),
        "POST",
        "/may-write",
        // As auth's AgentTree has it: its creator first.
        { ownerId, chain: [ownerId] },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    expect(await may(AGENT, OWNER)).toEqual({ may: true });
    expect(await may(STRANGERS_AGENT, STRANGER)).toEqual({ may: false });
    // Only api's start claim asks it, and a person's credential manages, never asks.
    expect(
      (
        await call(r, await person(OWNER), "POST", "/may-write", {
          ownerId: OWNER,
          chain: [],
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });
});
