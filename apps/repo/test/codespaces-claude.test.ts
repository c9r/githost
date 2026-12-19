// Claude's two paths in an account's keys object (codespaces-claude-ops.ts), in the Workers runtime: the owner's
// runtime credential (CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY), and the lease on a person's
// REMOTE_CONTROL_CREDENTIALS_JSON: given once per (boot, version), one holder, reseeded once to the holder when the
// person sets it anew, written back only by the holder and only while the version holds, gone when deleted, and the
// one-time carry that never overrides the person's own. Only api's claim reaches them. Every value is made up.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { openBox } from "@githost/lib/sealed-box";
import type * as CodespacesClaude from "../src/codespaces/codespaces-claude.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { sealValue } from "../src/ci/secret-seal.ts";

let next = 9700;
const fresh = (): number => (next += 1);

const LOGIN = "REMOTE_CONTROL_CREDENTIALS_JSON";
const BOOT_1 = "11111111-1111-4111-8111-111111111111";
const BOOT_2 = "22222222-2222-4222-8222-222222222222";
const AGENT = 77;

async function call<T>(
  name: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await env.KeysDomain.getByName(name).fetch(
    "https://keys.local/codespaces" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const api = (): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "codespaces-claude", anonymous: true },
  });

const auth = (
  id: number,
  purpose: "codespaces" | "codespaces-user" = "codespaces",
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, for: id },
  });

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

/** A person's account object, and a way to set and delete its secrets as auth would. */
async function person() {
  const id = fresh();
  const name = "a" + String(id);
  const token = await auth(id);
  return {
    id,
    name,
    set: async (secret: string, value: string) =>
      await call(name, token, "PUT", "/secrets/" + secret, {
        by: id,
        value: await sealedAt(name, token, value),
      }),
    remove: async (secret: string) =>
      await call(name, token, "DELETE", "/secrets/" + secret),
  };
}

const claude = async <T>(name: string, path: string, body: unknown) =>
  await call<T>(name, await api(), "POST", "/claude" + path, body);

const ask = (name: string, boot: string) =>
  claude<CodespacesClaude.LoginGiven>(name, "/login/ask", {
    agentId: AGENT,
    boot,
  });

const hold = (
  name: string,
  generation: number,
  put: { box: string; expiresAt: number } | null = null,
  boot = BOOT_1,
) =>
  claude<CodespacesClaude.LoginHeld>(name, "/login/hold", {
    agentId: AGENT,
    boot,
    generation,
    put,
  });

const opened = (id: number, name: string, box: string) =>
  openBox(
    TEST_KEYS.boxPrivate,
    "codespace-secret a" + String(id) + " " + name,
    box,
  );

describe("the runtime credential", () => {
  it("tells auth whether one is kept for an agent, never the box, and api nothing there", async () => {
    const p = await person();
    const claim = (id: number) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "codespaces-claude", for: id },
      });
    const kept = async (token: string) =>
      await call(p.name, token, "POST", "/claude/kept", { agentId: AGENT });
    expect((await kept(await claim(p.id))).body).toEqual({ kept: false });
    await p.set("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-made-up");
    expect((await kept(await claim(p.id))).body).toEqual({ kept: true });
    // Another account's claim, or api's, isn't for it; nor is auth's for anything that answers a box.
    expect([401, 403]).toContain((await kept(await claim(fresh()))).status);
    expect([401, 403]).toContain((await kept(await api())).status);
    for (const path of ["/runtime", "/login/ask", "/login/hold"])
      expect([401, 403]).toContain(
        (
          await call(p.name, await claim(p.id), "POST", "/claude" + path, {
            agentId: AGENT,
          })
        ).status,
      );
  });

  it("is CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, else none, and only api's claim reads it", async () => {
    const p = await person();
    expect((await claude(p.name, "/runtime", { agentId: AGENT })).body).toEqual(
      {
        runtime: null,
      },
    );
    await p.set("ANTHROPIC_API_KEY", "sk-ant-api03-made-up");
    const key = await claude<CodespacesClaude.Runtime>(p.name, "/runtime", {
      agentId: AGENT,
    });
    expect(key.body.runtime?.name).toBe("ANTHROPIC_API_KEY");
    expect(
      await opened(p.id, "ANTHROPIC_API_KEY", key.body.runtime?.box ?? ""),
    ).toBe("sk-ant-api03-made-up");
    await p.set("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-made-up");
    const token = await claude<CodespacesClaude.Runtime>(p.name, "/runtime", {
      agentId: AGENT,
    });
    expect(token.body.runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    // auth's claim for the account, or api's for a start, never reads it.
    const byAuth = await call(
      p.name,
      await auth(p.id),
      "POST",
      "/claude/runtime",
      {},
    );
    expect([401, 403]).toContain(byAuth.status);
    // Nor at a repository's level.
    const atRepo = await call(
      "r" + String(fresh()),
      await api(),
      "POST",
      "/claude/runtime",
      {},
    );
    expect(atRepo.status).toBe(403);
  });

  it("is only of those chosen for the agent, read afresh each time", async () => {
    const p = await person();
    const token = await auth(p.id, "codespaces-user");
    // A value goes sealed to the person's key, as gh sends it.
    const put = async (
      secret: string,
      body: { value?: { value: string } } & Record<string, unknown>,
    ) => {
      const sealed =
        body.value === undefined
          ? body
          : { ...body, value: await sealedAt(p.name, token, body.value.value) };
      expect([200, 201, 204]).toContain(
        (await call(p.name, token, "PUT", "/secrets/" + secret, sealed)).status,
      );
    };
    const of = async (agentId: number) =>
      (await claude<CodespacesClaude.Runtime>(p.name, "/runtime", { agentId }))
        .body;
    await put("CLAUDE_CODE_OAUTH_TOKEN", {
      by: p.id,
      value: { value: "sk-ant-oat01-made-up" },
    });
    // For all their agents, until the person says otherwise.
    expect((await of(AGENT)).runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    await put("CLAUDE_CODE_OAUTH_TOKEN", {
      by: p.id,
      agents: "selected",
      selectedAgents: [AGENT + 1],
    });
    expect(await of(AGENT)).toEqual({
      runtime: null,
      notChosen: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    expect((await of(AGENT + 1)).runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    // No agent named: only one that's for all of them.
    const unnamed = await claude<CodespacesClaude.Runtime>(
      p.name,
      "/runtime",
      {},
    );
    expect(unnamed.body.runtime).toBeNull();
    // The other name, where that one is for the agent.
    await put("ANTHROPIC_API_KEY", {
      by: p.id,
      value: { value: "sk-ant-api03-made-up" },
    });
    expect((await of(AGENT)).runtime?.name).toBe("ANTHROPIC_API_KEY");
  });
});

describe("the login's lease", () => {
  it("gives the login once per container start, to one holder at a time", async () => {
    const p = await person();
    expect((await ask(p.name, BOOT_1)).body).toEqual({ kind: "none" });
    await p.set(
      LOGIN,
      '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":1}}',
    );
    const given = (await ask(p.name, BOOT_1)).body;
    expect(given).toMatchObject({ kind: "given", generation: 1 });
    // The same start again: nothing.
    expect((await ask(p.name, BOOT_1)).body).toEqual({ kind: "refused" });
    // Another start while it's held: until when.
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "held" });
    // Let go, the next start gets it.
    await claude(p.name, "/login/release", { agentId: AGENT, boot: BOOT_1 });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
    // The old holder is lost.
    expect((await hold(p.name, 1)).body).toEqual({ kind: "lost" });
  });

  it("writes a later pair back into the secret, keeping its version, and never an earlier one", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    const kept = await hold(p.name, 1, {
      box: "b1.refreshed",
      expiresAt: 2_000,
    });
    expect(kept.body).toMatchObject({ kind: "held", kept: true });
    const older = await hold(p.name, 1, { box: "b1.older", expiresAt: 1_000 });
    expect(older.body).toMatchObject({ kind: "held", kept: false });
    const meta = await call<{ version: number }>(
      p.name,
      await auth(p.id),
      "GET",
      "/secrets/" + LOGIN,
    );
    expect(meta.body.version).toBe(1);
    // Another start can't write back.
    expect(
      (await hold(p.name, 1, { box: "b1.x", expiresAt: 9_000 }, BOOT_2)).body,
    ).toEqual({ kind: "lost" });
  });

  it("gives a login set anew to the holder once, as reseeded, and never takes its old chain back", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    await p.set(LOGIN, "v2");
    const reseeded = (
      await hold(p.name, 1, { box: "b1.old", expiresAt: 9_000 })
    ).body;
    expect(reseeded).toMatchObject({ kind: "reseeded", generation: 2 });
    if (reseeded.kind !== "reseeded") throw new Error("not reseeded");
    expect(await opened(p.id, LOGIN, reseeded.box)).toBe("v2");
    expect((await hold(p.name, 2)).body).toMatchObject({ kind: "held" });
    // Asking as if it hadn't been given generation 2: someone else in its container. Lost, and let go.
    await p.set(LOGIN, "v3");
    expect((await hold(p.name, 2)).body).toMatchObject({ kind: "reseeded" });
    expect((await hold(p.name, 2)).body).toEqual({ kind: "lost", again: true });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
  });

  it("says gone once the person deletes it, and lets an agent that may no longer hold it go", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    await claude(p.name, "/login/refuse", { agentId: AGENT });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
    await p.remove(LOGIN);
    expect((await hold(p.name, 1, null, BOOT_2)).body).toEqual({
      kind: "gone",
    });
  });

  it("carries the old store's login once, at its generation and with its holder, never over the person's own", async () => {
    const p = await person();
    const carry = (box: string) =>
      claude<CodespacesClaude.LoginCarried>(p.name, "/login/carry", {
        box,
        expiresAt: 5_000,
        generation: 7,
        by: p.id,
        holder: { boot: BOOT_1, agentId: AGENT, until: Date.now() + 60_000 },
      });
    expect((await carry("b1.carried")).body).toEqual({ carried: true });
    // The holder renews at its old generation and keeps it.
    expect((await hold(p.name, 7)).body).toMatchObject({ kind: "held" });
    // Its boot was given generation 7: never again.
    expect((await ask(p.name, BOOT_1)).body).toEqual({ kind: "refused" });
    expect((await carry("b1.again")).body).toEqual({ carried: false });
    // The person sets their own: the holder is reseeded at 8.
    await p.set(LOGIN, "theirs");
    expect((await hold(p.name, 7)).body).toMatchObject({
      kind: "reseeded",
      generation: 8,
    });
  });
});
