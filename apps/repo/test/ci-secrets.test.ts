// Actions secrets and variables (ci-secrets-ops.ts): GitHub's names and caps, a secret kept sealed
// and never shown, a value sent sealed to the repository's public key as `gh secret set` does, and
// who may read and write each.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import { sealValue } from "../src/ci/secret-seal.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { placeRepo } from "./directory.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
/** A collaborator with the read role (withReader). */
const READER = 88;
let next = 0;

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function repository(): Promise<number> {
  const repoId = 7700 + next++;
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
      name: "secrets-" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return repoId;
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

async function as(
  id: number,
  scopes?: Record<string, "read" | "write">,
  repos: number[] | "all" = "all",
): Promise<Record<string, string>> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token:
        scopes === undefined
          ? null
          : {
              id: "fine",
              repos,
              scopes,
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });
  return { authorization: "Bearer " + seal };
}

/** A call to the owner's Tenant, which must succeed. */
async function tenant(
  method: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  const res = await env.TenantDomain.getByName("t" + String(OWNER)).fetch(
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
}

/** The owner's Tenant holds `repoId`, and READER has the read role there: invited, and accepted. */
async function withReader(repoId: number): Promise<void> {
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
  await tenant("POST", "/", await by("auth", "construct"), {
    tenantId: OWNER,
    kind: "User",
    firstOwner: null,
  });
  await placeRepo(env.directory, repoId, OWNER);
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
          name: "secrets-" + String(repoId),
          ownerId: OWNER,
          visibility: "public",
        },
      ],
    },
  );
  const invited = await tenant("POST", "/reach/invitations", await as(OWNER), {
    kind: "repo",
    repoId,
    inviteeId: READER,
    role: "read",
  });
  await tenant(
    "POST",
    "/reach/invitations/" +
      String(Reflect.get(Object(invited), "inviteId")) +
      "/accept",
    await as(READER),
    null,
  );
}

async function call<T>(
  repoId: number,
  method: string,
  path: string,
  who: number | undefined,
  body?: unknown,
  scopes?: Record<string, "read" | "write">,
  repos?: number[],
): Promise<{ status: number; body: T }> {
  const res = await stub(repoId).fetch("https://repo" + path, {
    method,
    headers: who === undefined ? {} : await as(who, scopes, repos),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

/** `value` sealed to repository `r`'s public key, as `gh secret set` sends it. */
async function sealed(
  r: number,
  value: string,
): Promise<{ encrypted_value: string; key_id: string }> {
  const k = await call<{ keyId: string; key: string }>(
    r,
    "GET",
    "/ci/secrets/public-key",
    OWNER,
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted_value: encrypted, key_id: k.body.keyId };
}

describe("Actions secrets (/ci/secrets)", () => {
  it("keeps a value sealed, shows names and dates only, and refuses GitHub's bad names", async () => {
    const r = await repository();
    expect(
      (
        await call(
          r,
          "PUT",
          "/ci/secrets/npm_token",
          OWNER,
          await sealed(r, "first-plaintext"),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          r,
          "PUT",
          "/ci/secrets/NPM_TOKEN",
          OWNER,
          await sealed(r, "second-plaintext"),
        )
      ).status,
    ).toBe(204);
    const list = await call<{
      totalCount: number;
      secrets: { name: string }[];
    }>(r, "GET", "/ci/secrets", OWNER);
    expect(list.body.totalCount).toBe(1);
    expect(list.body.secrets.map((s) => s.name)).toEqual(["NPM_TOKEN"]);
    expect(JSON.stringify(list.body)).not.toContain("second-plaintext");
    const one = await call<Record<string, unknown>>(
      r,
      "GET",
      "/ci/secrets/NPM_TOKEN",
      OWNER,
    );
    expect(Object.keys(one.body).sort()).toEqual([
      "createdAt",
      "name",
      "updatedAt",
    ]);
    // At rest: sealed, never the value.
    await inRepo(r, (c) => {
      const stored = c.sql
        .exec<{ value: string }>(
          "SELECT value FROM ci_secrets WHERE name = 'NPM_TOKEN'",
        )
        .one().value;
      expect(stored.startsWith("s1.")).toBe(true);
      expect(stored).not.toContain("second-plaintext");
    });
    for (const bad of ["GITHUB_X", "1ABC", "A-B", "x".repeat(256)])
      expect([
        bad,
        (
          await call(
            r,
            "PUT",
            "/ci/secrets/" + bad,
            OWNER,
            await sealed(r, "v"),
          )
        ).status,
      ]).toEqual([bad, 422]);
    expect(
      (
        await call(
          r,
          "PUT",
          "/ci/secrets/BIG",
          OWNER,
          await sealed(r, "x".repeat(48 * 1024 + 1)),
        )
      ).status,
    ).toBe(422);
    expect(
      (await call(r, "DELETE", "/ci/secrets/NPM_TOKEN", OWNER)).status,
    ).toBe(204);
    expect(
      (await call(r, "DELETE", "/ci/secrets/NPM_TOKEN", OWNER)).status,
    ).toBe(404);
  });

  it("opens a value sealed to the repository's public key, and refuses another key's", async () => {
    const r = await repository();
    const key = await call<{ keyId: string; key: string }>(
      r,
      "GET",
      "/ci/secrets/public-key",
      OWNER,
    );
    expect(key.status).toBe(200);
    // The same key until it's replaced.
    expect(
      (await call(r, "GET", "/ci/secrets/public-key", OWNER)).body,
    ).toEqual(key.body);
    const pk = CiSecretsOps.unb64(key.body.key);
    if (pk === undefined) throw new Error("no key");
    const sealed = CiSecretsOps.b64(
      CiSecretsOps.sealTo(new TextEncoder().encode("hunter2"), pk),
    );
    expect(
      (
        await call(r, "PUT", "/ci/secrets/PW", OWNER, {
          encrypted_value: sealed,
          key_id: key.body.keyId,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(r, "PUT", "/ci/secrets/PW", OWNER, {
          encrypted_value: sealed,
          key_id: "1",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(r, "PUT", "/ci/secrets/PW", OWNER, {
          encrypted_value: "AAAA",
          key_id: key.body.keyId,
        })
      ).status,
    ).toBe(422);
    await inRepo(r, async (c) => {
      await CiSecretsOps.putSecret(
        c,
        "OTHER",
        await CiSecretsOps.sealedFor(c, "x"),
        1,
      );
      expect(await CiSecretsOps.secretsFor(c, ["PW", "NONE"])).toEqual({
        PW: "hunter2",
      });
      expect(await CiSecretsOps.secretsFor(c, [])).toEqual({});
      expect(await CiSecretsOps.secretsFor(c, "all")).toEqual({
        OTHER: "x",
        PW: "hunter2",
      });
    });
  });

  it("keeps at most 100, and is for secrets:write only", async () => {
    const r = await repository();
    let sealed: { encrypted_value: string; key_id: string } | undefined;
    await inRepo(r, async (c) => {
      for (let i = 0; i < 100; i++)
        await CiSecretsOps.putSecret(
          c,
          "S" + String(i),
          await CiSecretsOps.sealedFor(c, "v"),
          1,
        );
      const put = await CiSecretsOps.sealedFor(c, "w");
      sealed = { encrypted_value: put.encrypted, key_id: put.keyId };
    });
    expect(
      (await call(r, "PUT", "/ci/secrets/ONE_MORE", OWNER, sealed)).status,
    ).toBe(422);
    expect((await call(r, "PUT", "/ci/secrets/S1", OWNER, sealed)).status).toBe(
      204,
    );
    // A value in clear is never taken, as GitHub never takes one (MECHANISMS.md §9).
    expect(
      (await call(r, "PUT", "/ci/secrets/S1", OWNER, { value: "w" })).status,
    ).toBe(422);
    // A reader of a public repository, and anyone signed out: never.
    expect((await call(r, "GET", "/ci/secrets", undefined)).status).toBe(401);
    expect([403, 404]).toContain(
      (await call(r, "GET", "/ci/secrets", 99)).status,
    );
    expect([403, 404]).toContain(
      (await call(r, "GET", "/ci/secrets/public-key", 99)).status,
    );
  });
});

describe("Actions variables (/ci/variables)", () => {
  it("creates, reads, renames and deletes, with GitHub's names and caps", async () => {
    const r = await repository();
    await withReader(r);
    expect(
      (
        await call(r, "POST", "/ci/variables", OWNER, {
          name: "region",
          value: "eu",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(r, "POST", "/ci/variables", OWNER, {
          name: "REGION",
          value: "us",
        })
      ).status,
    ).toBe(409);
    // Configuration, not secrets, but for those with a role here, read being enough: not a public
    // repository's other readers', nor anyone's signed out.
    expect(
      (await call(r, "GET", "/ci/variables/REGION", READER)).body,
    ).toMatchObject({ name: "REGION", value: "eu" });
    expect((await call(r, "GET", "/ci/variables", READER)).status).toBe(200);
    expect((await call(r, "GET", "/ci/secrets", READER)).status).toBe(403);
    for (const path of ["/ci/variables", "/ci/variables/REGION"]) {
      expect((await call(r, "GET", path, 99)).status).toBe(403);
      expect((await call(r, "GET", path, undefined)).status).toBe(401);
    }
    expect(
      (await call(r, "PATCH", "/ci/variables/REGION", OWNER, { name: "zone" }))
        .status,
    ).toBe(204);
    expect((await call(r, "GET", "/ci/variables/REGION", OWNER)).status).toBe(
      404,
    );
    expect(
      (await call(r, "GET", "/ci/variables/ZONE", OWNER)).body,
    ).toMatchObject({ value: "eu" });
    expect([403, 404]).toContain(
      (await call(r, "POST", "/ci/variables", 99, { name: "X", value: "y" }))
        .status,
    );
    expect(
      (
        await call(r, "POST", "/ci/variables", OWNER, {
          name: "GITHUB_SHA",
          value: "y",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(r, "POST", "/ci/variables", OWNER, {
          name: "BIG",
          value: "x".repeat(48 * 1024 + 1),
        })
      ).status,
    ).toBe(422);
    // 256 KB in all.
    for (let i = 0; i < 5; i++)
      expect(
        (
          await call(r, "POST", "/ci/variables", OWNER, {
            name: "V" + String(i),
            value: "x".repeat(48 * 1024),
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await call(r, "POST", "/ci/variables", OWNER, {
          name: "V5",
          value: "x".repeat(48 * 1024),
        })
      ).status,
    ).toBe(422);
    const list = await call<{ totalCount: number }>(
      r,
      "GET",
      "/ci/variables?limit=2",
      OWNER,
    );
    expect(list.body.totalCount).toBe(6);
    expect((await call(r, "DELETE", "/ci/variables/ZONE", OWNER)).status).toBe(
      204,
    );
    expect((await call(r, "DELETE", "/ci/variables/ZONE", OWNER)).status).toBe(
      404,
    );
  });

  it("asks a fine-grained token for variables, as GitHub does: actions isn't enough", async () => {
    const r = await repository();
    const ask = async (
      method: string,
      path: string,
      scopes: Record<string, "read" | "write">,
      body?: unknown,
    ): Promise<number> =>
      (await call(r, method, path, OWNER, body, scopes)).status;
    const made = { name: "REGION", value: "eu" };
    expect(await ask("POST", "/ci/variables", { actions: "write" }, made)).toBe(
      403,
    );
    expect(
      await ask("POST", "/ci/variables", { variables: "read" }, made),
    ).toBe(403);
    expect(
      await ask("POST", "/ci/variables", { variables: "write" }, made),
    ).toBe(201);
    expect(await ask("GET", "/ci/variables", { actions: "write" })).toBe(403);
    expect(await ask("GET", "/ci/variables", { variables: "read" })).toBe(200);
    // A token that leaves this public repository out reads it as a visitor would: not these.
    for (const path of ["/ci/variables", "/ci/variables/REGION"])
      expect(
        (
          await call(r, "GET", path, OWNER, undefined, { variables: "read" }, [
            r + 100_000,
          ])
        ).status,
      ).toBe(403);
    expect(await ask("GET", "/ci/secrets", { variables: "write" })).toBe(403);
    expect(await ask("GET", "/ci/secrets", { secrets: "write" })).toBe(200);
  });
});
