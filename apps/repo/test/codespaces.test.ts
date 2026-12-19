// GitHub's Codespaces secrets in the keys object of their level, in the Workers runtime: a value is kept only
// sealed to the engine (bound to its level, id and name), a sealed PUT opens only with that level's key, an
// account's object answers only auth's claim for that very account and a repository's only Repo's, and a
// start's read gets boxes by GitHub's visibility, with none for a secret that has a place. Every value here
// is made up.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as KeyPlace from "@githost/lib/key-place";
import { openBox } from "@githost/lib/sealed-box";
import { b64, sealTo, sealValue, unb64 } from "../src/ci/secret-seal.ts";
import * as Codespaces from "../src/codespaces/codespaces.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const encoder = new TextEncoder();
let next = 9100;
const fresh = (): number => (next += 1);

const VALUE = "made-up-" + "v".repeat(24);
const WHERE: KeyPlace.Place = {
  hosts: ["api.example.com"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: null,
};

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

/** The clear value in a PUT's body, written as `{value: {value}}`. */
function clearValue(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)["value"];
  if (typeof value !== "object" || value === null) return undefined;
  const clear = (value as Record<string, unknown>)["value"];
  return typeof clear === "string" ? clear : undefined;
}

async function call<T>(
  name: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  // A value written in clear here, `{value: {value}}`, goes sealed to this level's key, as gh sends it: the keys
  // object takes nothing else (MECHANISMS.md §9).
  const clear = clearValue(body);
  if (clear !== undefined)
    body = {
      ...(body as Record<string, unknown>),
      value: await sealedAt(name, token, clear),
    };
  const stub = env.KeysDomain.getByName(name);
  const res = await stub.fetch("https://keys.local/codespaces" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const KEYS_BY_ISS = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
  mcp: TEST_KEYS.mcpPrivate,
} as const;

const claim = (
  iss: keyof typeof KEYS_BY_ISS,
  purpose: string,
  forId: number,
): Promise<string> =>
  testSeal({
    iss,
    key: KEYS_BY_ISS[iss],
    sub: { kind: "service", purpose, for: forId },
  });

/** auth's claim for account `id`, and the object it's for. */
async function account(
  id: number,
): Promise<{ name: string; token: string; scope: Codespaces.Scope }> {
  return {
    name: "a" + String(id),
    token: await claim("auth", "codespaces", id),
    scope: { kind: "account", accountId: id },
  };
}

/** `value` as a PUT to keys object `name` carries it: sealed to that level's public key, as `gh` seals it. */
async function sealedAt(
  name: string,
  token: string,
  value: string,
): Promise<{ encrypted: string; keyId: string }> {
  const k = await call<{ keyId: string; key: string }>(
    name,
    token,
    "GET",
    "/public-key",
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted, keyId: k.body.keyId };
}

const opened = (scope: Codespaces.Scope, name: string, box: string) =>
  openBox(TEST_KEYS.boxPrivate, Codespaces.boxContext(scope, name), box);

describe("an account's codespace secrets", () => {
  it("holds a person's own secret selected, whoever calls, and lets that claim nowhere else", async () => {
    const id = fresh();
    const name = "a" + String(id);
    const user = await claim("auth", "codespaces-user", id);
    const put = await call<Codespaces.PutAnswer>(
      name,
      user,
      "PUT",
      "/secrets/MINE",
      { by: id, value: await sealedAt(name, user, VALUE) },
    );
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    expect(put.body.secret).toMatchObject({
      visibility: "selected",
      selectedCount: 0,
    });
    for (const visibility of ["all", "private"])
      expect(
        (
          await call(name, user, "PUT", "/secrets/MINE", {
            by: id,
            visibility,
          })
        ).status,
        visibility,
      ).toBe(422);
    const again = await call<Codespaces.PutAnswer>(
      name,
      user,
      "PUT",
      "/secrets/MINE",
      { by: id, visibility: "selected", selected: [501] },
    );
    expect(again.body.secret).toMatchObject({
      visibility: "selected",
      selectedCount: 1,
    });
    // None selected: no machine has it.
    const start = await call<Codespaces.StartAnswer>(
      name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: 502, private: false },
    );
    expect(start.body.secrets).toEqual([]);
    // For that account alone, and never a repository's.
    expect(
      (await call("a" + String(id + 1), user, "GET", "/secrets")).status,
    ).toBe(403);
    expect(
      (
        await call(
          "r" + String(id),
          await claim("auth", "codespaces-user", id),
          "GET",
          "/secrets",
        )
      ).status,
    ).toBe(403);
  });

  it("keeps a value only sealed to the engine, bound to its level, id and name, and never answers it", async () => {
    const a = await account(fresh());
    const put = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/my_token",
      {
        by: 7,
        value: await sealedAt(a.name, a.token, VALUE),
      },
    );
    expect(put.status).toBe(201);
    expect(put.body.secret).toMatchObject({
      name: "MY_TOKEN",
      visibility: "all",
      version: 1,
      updatedBy: 7,
      place: null,
      selectedCount: 0,
    });
    expect(JSON.stringify(put.body)).not.toContain(VALUE);
    const listed = await call<Codespaces.Secrets>(
      a.name,
      a.token,
      "GET",
      "/secrets",
    );
    expect(listed.body.totalCount).toBe(1);
    expect(JSON.stringify(listed.body)).not.toContain(VALUE);
    const got = await call(a.name, a.token, "GET", "/secrets/MY_TOKEN");
    expect(JSON.stringify(got.body)).not.toContain(VALUE);

    const start = await call<Codespaces.StartAnswer>(
      a.name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: null, private: false },
    );
    const [only] = start.body.secrets;
    expect(only?.name).toBe("MY_TOKEN");
    expect(await opened(a.scope, "MY_TOKEN", only?.box ?? "")).toBe(VALUE);
    // Bound to its name and scope: it opens as nothing else.
    expect(await opened(a.scope, "OTHER", only?.box ?? "")).toBeUndefined();
    expect(
      await opened(
        {
          kind: "repository",
          repoId: a.scope.kind === "account" ? a.scope.accountId : 0,
        },
        "MY_TOKEN",
        only?.box ?? "",
      ),
    ).toBeUndefined();

    // Set again: a new box and the next version.
    const again = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/MY_TOKEN",
      {
        by: 7,
        value: await sealedAt(a.name, a.token, VALUE + "2"),
      },
    );
    expect(again.status).toBe(200);
    expect(again.body.secret.version).toBe(2);
  });

  it("still answers once started without its name, which it keeps from before", async () => {
    const id = fresh();
    const a = await account(id);
    const put = await call(a.name, a.token, "PUT", "/secrets/KEPT", {
      by: id,
      value: { value: VALUE },
    });
    expect(put.status).toBe(201);
    // Started by its id alone, it has no name, and calls by name after that find it as it is.
    const unnamed = () =>
      env.KeysDomain.get(
        env.KeysDomain.idFromString(
          env.KeysDomain.idFromName(a.name).toString(),
        ),
      );
    await runInDurableObject(unnamed(), (_d, state: DurableObjectState) => {
      state.abort("started again without its name");
    }).catch(() => undefined);
    await runInDurableObject(unnamed(), (_d, state: DurableObjectState) => {
      expect(state.id.name).toBeUndefined();
    });
    const kept = await call(a.name, a.token, "GET", "/secrets/KEPT");
    expect(kept.status).toBe(200);
    const { token } = await account(id + 100_000);
    expect((await call(a.name, token, "GET", "/secrets/KEPT")).status).not.toBe(
      200,
    );
  });

  it("opens a value sealed to this level's public key, as gh seals one, and refuses another level's key", async () => {
    const a = await account(fresh());
    const b = await account(fresh());
    const key = await call<Codespaces.PublicKey>(
      a.name,
      a.token,
      "GET",
      "/public-key",
    );
    expect(key.status).toBe(200);
    const pk = unb64(key.body.key);
    if (pk === undefined) throw new Error("no key");
    const encrypted = b64(sealTo(encoder.encode(VALUE), pk));
    const put = await call(a.name, a.token, "PUT", "/secrets/SEALED", {
      by: 7,
      value: { encrypted, keyId: key.body.keyId },
    });
    expect(put.status).toBe(201);
    const start = await call<Codespaces.StartAnswer>(
      a.name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: null, private: false },
    );
    expect(
      await opened(a.scope, "SEALED", start.body.secrets[0]?.box ?? ""),
    ).toBe(VALUE);

    // b's own key is another: a's box, or a's key_id, doesn't set a secret at b.
    const bKey = await call<Codespaces.PublicKey>(
      b.name,
      b.token,
      "GET",
      "/public-key",
    );
    expect(bKey.body.key).not.toBe(key.body.key);
    const wrong = await call(b.name, b.token, "PUT", "/secrets/SEALED", {
      by: 7,
      value: { encrypted, keyId: bKey.body.keyId },
    });
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).not.toContain(VALUE);
  });

  it("answers only auth's claim for this very account", async () => {
    const id = fresh();
    const name = "a" + String(id);
    for (const token of [
      await claim("auth", "codespaces", id + 1),
      await claim("repo", "codespaces", id),
    ])
      expect((await call(name, token, "GET", "/secrets")).status).toBe(403);
    // A claim of no accepted issuer or purpose never gets past the route.
    for (const token of [
      await claim("mcp", "codespaces", id),
      await claim("auth", "keys", id),
    ])
      expect((await call(name, token, "GET", "/secrets")).status).toBe(401);
    // A start's claim reads a start, and nothing else.
    const start = await claim("api", "codespaces-start", 1);
    expect((await call(name, start, "GET", "/secrets")).status).toBe(401);
    const manage = await claim("auth", "codespaces", id);
    expect(
      (
        await call(name, manage, "POST", "/start", {
          repoId: null,
          private: false,
        })
      ).status,
    ).toBe(401);
  });

  it("gives a start what GitHub's visibility gives, and no box for a secret with a place", async () => {
    const a = await account(fresh());
    const put = async (name: string, body: Record<string, unknown>) =>
      call(a.name, a.token, "PUT", "/secrets/" + name, {
        by: 7,
        value: await sealedAt(a.name, a.token, VALUE),
        ...body,
      });
    await put("ALL", {});
    await put("PRIV", { visibility: "private" });
    await put("SEL", { selected: [501, 502] });
    await put("PLACED", { place: WHERE });
    await put(Codespaces.LOGIN_NAME, {});
    const names = async (repoId: number | null, isPrivate: boolean) =>
      (
        await call<Codespaces.StartAnswer>(
          a.name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/start",
          { repoId, private: isPrivate },
        )
      ).body.secrets;
    expect((await names(null, false)).map((s) => s.name)).toEqual([
      "ALL",
      "PLACED",
    ]);
    expect((await names(600, true)).map((s) => s.name)).toEqual([
      "ALL",
      "PLACED",
      "PRIV",
    ]);
    expect((await names(501, false)).map((s) => s.name)).toEqual([
      "ALL",
      "PLACED",
      "SEL",
    ]);
    const placed = (await names(null, false)).find((s) => s.name === "PLACED");
    expect(placed).toMatchObject({ box: null, place: WHERE });

    // Selection: set, add, remove, read; gone with its secret.
    await call(a.name, a.token, "PUT", "/secrets/SEL/repositories", {
      repoIds: [700],
    });
    await call(
      a.name,
      a.token,
      "PUT",
      "/secrets/SEL/repositories/701",
      undefined,
    );
    await call(
      a.name,
      a.token,
      "DELETE",
      "/secrets/SEL/repositories/700",
      undefined,
    );
    const sel = await call<Codespaces.Selected>(
      a.name,
      a.token,
      "GET",
      "/secrets/SEL/repositories",
    );
    expect(sel.body).toEqual({ totalCount: 1, repoIds: [701] });
    const listed = await call<Codespaces.Secrets>(
      a.name,
      a.token,
      "GET",
      "/secrets",
    );
    expect(
      listed.body.secrets.map((s) => [s.name, s.selectedCount]),
    ).toContainEqual(["SEL", 1]);
    expect((await call(a.name, a.token, "DELETE", "/secrets/SEL")).status).toBe(
      204,
    );
    expect(
      (await call(a.name, a.token, "GET", "/secrets/SEL/repositories")).status,
    ).toBe(404);
  });

  it("holds GitHub's names and caps", async () => {
    const a = await account(fresh());
    for (const bad of [
      "GITHUB_X",
      "1ABC",
      "GITHOST_API",
      "GITHOSTD_DOOR_KEY",
      "claude_env_file",
      // What a program reads for something else: lib's one rule refuses it as a value is set.
      "LD_PRELOAD",
      "HTTPS_PROXY",
    ])
      expect(
        (
          await call(a.name, a.token, "PUT", "/secrets/" + bad, {
            by: 7,
            value: await sealedAt(a.name, a.token, "x"),
          })
        ).status,
      ).toBe(422);
    expect(
      (
        await call(a.name, a.token, "PUT", "/secrets/BIG", {
          by: 7,
          value: await sealedAt(
            a.name,
            a.token,
            "x".repeat(Codespaces.MAX_SECRET_BYTES + 1),
          ),
        })
      ).status,
    ).toBe(422);
    // A change of the rest only, of a secret that isn't there, is 404.
    expect(
      (
        await call(a.name, a.token, "PUT", "/secrets/NOPE", {
          by: 7,
          visibility: "all",
        })
      ).status,
    ).toBe(404);
  });
});

describe("a repository's codespace secrets", () => {
  it("answers only Repo's claim, and every secret is for the whole repository", async () => {
    const repoId = fresh();
    const name = "r" + String(repoId);
    const token = await claim("repo", "codespaces", 7);
    const put = await call<Codespaces.PutAnswer>(
      name,
      token,
      "PUT",
      "/secrets/DEPLOY",
      {
        by: 7,
        value: await sealedAt(name, token, VALUE),
        visibility: "selected",
        selected: [1],
      },
    );
    expect(put.status).toBe(201);
    expect(put.body.secret.visibility).toBe("all");
    expect(
      (
        await call(
          name,
          await claim("auth", "codespaces", repoId),
          "GET",
          "/secrets",
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(name, token, "GET", "/secrets/DEPLOY/repositories")).status,
    ).toBe(404);
    const start = await call<Codespaces.StartAnswer>(
      name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId, private: true },
    );
    expect(
      await opened(
        { kind: "repository", repoId },
        "DEPLOY",
        start.body.secrets[0]?.box ?? "",
      ),
    ).toBe(VALUE);
  });
});

describe("a held-back secret goes somewhere new, or into machines, only with its value again", () => {
  it.each([
    ["a person's", "auth", "codespaces-user", "a"],
    ["an organization's", "auth", "codespaces", "a"],
    ["a repository's", "repo", "codespaces", "r"],
  ] as const)("%s", async (_level, iss, purpose, prefix) => {
    const id = fresh();
    const token = await claim(iss, purpose, id);
    const path = "/secrets/CLOUDFLARE_API_TOKEN";
    const put = (body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(prefix + String(id), token, "PUT", path, {
        by: id,
        ...body,
      });
    const value = { value: VALUE };
    const twoHosts = { ...WHERE, hosts: ["api.example.com", "b.example.com"] };
    const oneCall = {
      ...WHERE,
      calls: [{ name: "me", method: "GET", path: "/v1/me" }],
    };
    expect((await put({ value })).status).toBe(201);
    // Holding it back, then narrowing where it goes, host by host and call by call.
    for (const place of [twoHosts, WHERE, oneCall])
      expect((await put({ place })).status, JSON.stringify(place)).toBe(200);
    for (const place of [
      null,
      WHERE,
      { ...oneCall, hosts: ["other.example.net"] },
      { ...oneCall, headers: [{ header: "x-other", how: "bare" }] },
    ]) {
      const refused = await put({ place });
      expect(refused.status, JSON.stringify(place)).toBe(422);
      expect(refused.body).toMatchObject({ type: "value-needed" });
    }
    const now = await call<Codespaces.SecretVal>(
      prefix + String(id),
      token,
      "GET",
      path,
    );
    expect(now.body.place).toEqual(oneCall);
    // With the value, anywhere its setter says.
    expect((await put({ value, place: twoHosts })).body.secret.place).toEqual(
      twoHosts,
    );
    expect((await put({ value, place: null })).body.secret.place).toBeNull();
  });
});

describe("a new model login is held back to Anthropic's API unless its setter says otherwise", () => {
  it.each([
    ["an organization's", "auth", "a"],
    ["a repository's", "repo", "r"],
  ] as const)("%s", async (_level, iss, prefix) => {
    const id = fresh();
    const token = await claim(iss, "codespaces", id);
    const path = "/secrets/ANTHROPIC_API_KEY";
    const put = (body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(prefix + String(id), token, "PUT", path, {
        by: id,
        value: { value: VALUE },
        ...body,
      });
    const made = await put({});
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatchObject({
      agents: "all",
      place: {
        hosts: ["api.anthropic.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
      },
    });
    const start = await call<Codespaces.StartAnswer>(
      prefix + String(id),
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: id, private: true },
    );
    expect(start.body.secrets.map((s) => s.name)).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
    expect(start.body.secrets[0]?.box).toBeNull();
    // Setting the value again keeps the place it has, whatever the default.
    expect((await put({ place: null })).body.secret.place).toBeNull();
    expect((await put({})).body.secret.place).toBeNull();
  });
});

describe("a person's secrets, by agent, and held back (access.md §5, MECHANISMS.md §9)", () => {
  const AGENT = 2 ** 40 + 11;
  const OTHER = 2 ** 40 + 12;

  /** A person's own account, on auth's `codespaces-user` claim. */
  async function person() {
    const id = fresh();
    const name = "a" + String(id);
    const token = await claim("auth", "codespaces-user", id);
    const put = (secret: string, body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(name, token, "PUT", "/secrets/" + secret, {
        by: id,
        ...body,
      });
    const start = async (agentId: number | null, repoId: number | null = 501) =>
      (
        await call<Codespaces.StartAnswer>(
          name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/start",
          { repoId, private: false, agentId },
        )
      ).body.secrets;
    const use = async (secret: string, agentId: number, repoId = 501) =>
      (
        await call<Codespaces.UseAnswer>(
          name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/use",
          { name: secret, repoId, private: false, agentId },
        )
      ).body;
    return { id, name, token, put, start, use };
  }

  it("starts the model login for all their agents, held back to Anthropic's API, and anything else for none", async () => {
    const p = await person();
    const key = await p.put("ANTHROPIC_API_KEY", {
      value: { value: "sk-ant-api03-" + "k".repeat(40) },
      selected: [501],
    });
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    expect(key.body.secret).toMatchObject({
      agents: "all",
      place: {
        hosts: ["api.anthropic.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
      },
    });
    const other = await p.put("CLOUDFLARE_API_TOKEN", {
      value: { value: VALUE },
      selected: [501],
    });
    expect(other.body.secret).toMatchObject({
      agents: "selected",
      place: null,
    });
    // Only the model login reaches an agent, as a stand-in to be: no box, a shape.
    const got = await p.start(AGENT);
    expect(got.map((s) => s.name)).toEqual(["ANTHROPIC_API_KEY"]);
    expect(got[0]).toMatchObject({ box: null });
    expect(got[0]?.shape?.prefix).toBe("sk-ant-api03-");
    // Saying otherwise in the same PUT is the setter's choice.
    const plain = await p.put("ANTHROPIC_AUTH_TOKEN", {
      value: { value: VALUE },
      agents: "all",
      place: null,
      selected: [501],
    });
    expect(plain.body.secret).toMatchObject({ agents: "all", place: null });
  });

  it("gives a secret to the agents chosen, and a start or a use to no other", async () => {
    const p = await person();
    await p.put("CLOUDFLARE_API_TOKEN", {
      value: { value: VALUE },
      selected: [501],
      selectedAgents: [AGENT],
      place: WHERE,
    });
    expect((await p.start(AGENT)).map((s) => s.name)).toEqual([
      "CLOUDFLARE_API_TOKEN",
    ]);
    expect(await p.start(OTHER)).toEqual([]);
    // The key door's ask: the box while it applies to that start, refused from the moment it doesn't.
    const may = await p.use("CLOUDFLARE_API_TOKEN", AGENT);
    expect(may).toMatchObject({ may: true, place: WHERE });
    if (!may.may) throw new Error("refused");
    expect(
      await opened(
        { kind: "account", accountId: p.id },
        "CLOUDFLARE_API_TOKEN",
        may.box,
      ),
    ).toBe(VALUE);
    expect(await p.use("CLOUDFLARE_API_TOKEN", OTHER)).toMatchObject({
      may: false,
    });
    expect(await p.use("CLOUDFLARE_API_TOKEN", AGENT, 999)).toMatchObject({
      may: false,
    });
    await call(
      p.name,
      p.token,
      "DELETE",
      "/secrets/CLOUDFLARE_API_TOKEN/agents/" + String(AGENT),
    );
    expect(await p.use("CLOUDFLARE_API_TOKEN", AGENT)).toMatchObject({
      may: false,
    });
    // Given again, then no longer held back: a use is refused (its value reaches a machine only at a start).
    await call(p.name, p.token, "PUT", "/secrets/CLOUDFLARE_API_TOKEN/agents", {
      agentIds: [AGENT],
    });
    expect(await p.use("CLOUDFLARE_API_TOKEN", AGENT)).toMatchObject({
      may: true,
    });
    await p.put("CLOUDFLARE_API_TOKEN", {
      value: { value: VALUE },
      place: null,
    });
    expect(await p.use("CLOUDFLARE_API_TOKEN", AGENT)).toMatchObject({
      may: false,
    });
    const listed = await call<Codespaces.SelectedAgents>(
      p.name,
      p.token,
      "GET",
      "/secrets/CLOUDFLARE_API_TOKEN/agents",
    );
    expect(listed.body).toEqual({ totalCount: 1, agentIds: [AGENT] });
  });

  it("says which secrets an agent uses, and gives a newly made one the named secrets in one call", async () => {
    const p = await person();
    await p.put("ANTHROPIC_API_KEY", {
      value: { value: VALUE },
      selected: [501],
    });
    await p.put("DEPLOY", {
      value: { value: VALUE },
      selected: [501],
      selectedAgents: [AGENT],
    });
    await p.put("OTHER", { value: { value: VALUE }, selected: [501] });
    const forAgent = async (agentId: number) =>
      (
        await call<Codespaces.AgentSecrets>(
          p.name,
          p.token,
          "GET",
          "/agents/" + String(agentId),
        )
      ).body.secrets.map((s) => s.name);
    expect(await forAgent(AGENT)).toEqual(["ANTHROPIC_API_KEY", "DEPLOY"]);
    expect(await forAgent(OTHER)).toEqual(["ANTHROPIC_API_KEY"]);
    const gave = await call(
      p.name,
      p.token,
      "POST",
      "/agents/" + String(OTHER) + "/select",
      {
        names: ["deploy", "ANTHROPIC_API_KEY"],
      },
    );
    expect(gave.status).toBe(204);
    expect(await forAgent(OTHER)).toEqual(["ANTHROPIC_API_KEY", "DEPLOY"]);
    // A name that isn't there gives nothing at all.
    const none = await call(
      p.name,
      p.token,
      "POST",
      "/agents/" + String(OTHER + 1) + "/select",
      {
        names: ["OTHER", "MISSING"],
      },
    );
    expect(none.status).toBe(404);
    expect(await forAgent(OTHER + 1)).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("takes no agent choice or place for the Remote Control login, which goes by each agent's Remote Control", async () => {
    const p = await person();
    const LOGIN = Codespaces.LOGIN_NAME;
    const made = await p.put(LOGIN, { value: { value: VALUE } });
    expect(made.body.secret).toMatchObject({ agents: "all", place: null });
    for (const body of [
      { agents: "selected" },
      { selectedAgents: [AGENT] },
      { place: WHERE },
    ])
      expect((await p.put(LOGIN, body)).status).toBe(422);
    const at = "/secrets/" + LOGIN + "/agents";
    const one = at + "/" + String(AGENT);
    const statuses = [
      await call(p.name, p.token, "PUT", at, { agentIds: [AGENT] }),
      await call(p.name, p.token, "PUT", one),
      await call(p.name, p.token, "DELETE", one),
    ].map((r) => r.status);
    expect(statuses).toEqual([422, 422, 422]);
    // One kept as "selected" reads "all" too, with no list, and setting it again leaves it so.
    await runInDurableObject(
      env.KeysDomain.getByName(p.name),
      (_: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE codespaces_secrets SET agents = 'selected' WHERE name = ?",
          LOGIN,
        );
        state.storage.sql.exec(
          "INSERT INTO codespaces_selected_agents (name, agent_id) VALUES (?, ?)",
          LOGIN,
          AGENT,
        );
      },
    );
    const kept = await call<Codespaces.SecretVal>(
      p.name,
      p.token,
      "GET",
      "/secrets/" + LOGIN,
    );
    expect(kept.body).toMatchObject({ agents: "all", selectedAgentsCount: 0 });
    const list = await call<Codespaces.SelectedAgents>(
      p.name,
      p.token,
      "GET",
      at,
    );
    expect(list.body).toEqual({ totalCount: 0, agentIds: [] });
    const again = await p.put(LOGIN, { value: { value: VALUE } });
    expect(again.body.secret).toMatchObject({ agents: "all", place: null });
  });

  it("keeps agents a person's own: an organization's secret takes no agent selection", async () => {
    const a = await account(fresh());
    const refused = await call(a.name, a.token, "PUT", "/secrets/ORG_TOKEN", {
      by: 7,
      value: { value: VALUE },
      selectedAgents: [AGENT],
    });
    expect(refused.status).toBe(422);
    const made = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/ORG_TOKEN",
      {
        by: 7,
        value: { value: VALUE },
      },
    );
    expect(made.body.secret).toMatchObject({ agents: "all", place: null });
    expect([401, 403]).toContain(
      (await call(a.name, a.token, "GET", "/secrets/ORG_TOKEN/agents")).status,
    );
  });
});
