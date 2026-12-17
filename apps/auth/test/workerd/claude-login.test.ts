// The owner's claude.ai sign-in, kept for the one opted-in agent container that holds it under Remote Control
// (program projects/keys/notebooks/claude-login.md): given once per container start, to one holder at a time, only
// while the agent stands and its owner has Remote Control on; a refreshed pair kept only from the holder and only if
// later; a new CLAUDE_LOGIN re-seeding first and taking the lease from the old holder. auth only ever sees boxes,
// so these are stand-in strings.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as ClaudeSql from "../../src/claude/claude-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const SEED_A = { seed: "a".repeat(64), box: "b1.seed-a", expiresAt: 1_000 };
const SEED_B = { seed: "b".repeat(64), box: "b1.seed-b", expiresAt: 900 };
const BOOT_1 = "11111111-1111-4111-8111-111111111111";
const BOOT_2 = "22222222-2222-4222-8222-222222222222";
const BOOT_3 = "33333333-3333-4333-8333-333333333333";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
  // A key, so a start picks the agent's own container runner.
  const key = await call(
    await principalSeal("person", "session"),
    "PUT",
    "/claude-key",
    { key: "sk-ant-stand-in-a-for-tests" },
  );
  expect(key.status).toBe(200);
  const picked = await call(
    await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
    "POST",
    "/runners/pick",
    { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  );
  expect(picked.status).toBe(200);
}

async function call(
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
    text,
  };
}

/** The engine's claim for the agent's container. */
const engine = (): Promise<string> =>
  serviceSeal("engine", "container", { for: ACCOUNTS.agent });

const ask = async (boot: string, seed = SEED_A) =>
  (await call(await engine(), "POST", "/claude-login", { seed, boot })).body;

const renew = async (generation: number, seed = SEED_A, boot = BOOT_1) =>
  (
    await call(await engine(), "POST", "/claude-login/lease", {
      seed,
      boot,
      generation,
    })
  ).body;

const put = async (
  generation: number,
  box: string,
  expiresAt: number,
  boot = BOOT_1,
) =>
  (
    await call(await engine(), "PUT", "/claude-login", {
      seed: SEED_A,
      boot,
      generation,
      box,
      expiresAt,
    })
  ).body;

const release = async (boot: string) =>
  (await call(await engine(), "DELETE", "/claude-login/lease", { boot }))
    .status;

/**
 * Turn the agent's Remote Control on or off, on by `by`: the person the agent answers to (its owner) unless a test says otherwise.
 */
async function remoteControl(
  on: boolean,
  by: number = ACCOUNTS.person,
): Promise<void> {
  await runInDurableObject(stubOf("agent"), (_i, state) => {
    SessionSql.setRemoteControl(
      state.storage.sql,
      ACCOUNTS.agent,
      on ? { by, at: Date.now() } : undefined,
    );
  });
}

const row = () =>
  runInDurableObject(stubOf("person"), (_i, state) =>
    ClaudeSql.selectLogin(state.storage.sql, ACCOUNTS.person),
  );

describe("the owner's Claude sign-in", () => {
  it("is given only to an opted-in agent's container, once per container start", async () => {
    await world();
    // Not opted in: nothing, and nothing kept.
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    await remoteControl(true);
    const given = await ask(BOOT_1);
    expect(given).toMatchObject({
      kind: "given",
      box: SEED_A.box,
      generation: 1,
    });
    // The same start asking again (anything else in that container) gets nothing.
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    // The agent's next container start gets it once the first lets it go.
    expect(await release(BOOT_1)).toBe(204);
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given", generation: 1 });
    // Only the engine's claim for a container: a person's seal is refused.
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "POST",
          "/claude-login",
          { seed: SEED_A, boot: BOOT_3 },
        )
      ).status,
    ).toBe(403);
  });

  it("tells the owner's own people which agent holds the lease, and nobody else", async () => {
    await world();
    const holding = async (bearer: string) =>
      await call(bearer, "GET", "/claude-login");
    const person = await principalSeal("person", "session");
    // Nothing kept yet: no holder.
    expect((await holding(person)).body).toEqual({ kept: false, holder: null });
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    const held = (await holding(person)).body;
    expect(held).toMatchObject({
      kept: true,
      holder: { agentId: ACCOUNTS.agent },
    });
    // Never anything of the pair.
    expect(JSON.stringify(held)).not.toContain(SEED_A.box);
    // Not the agent itself, nor a stranger.
    expect(
      (await holding(await principalSeal("agent", "session"))).status,
    ).toBe(403);
    expect(
      (await holding(await principalSeal("stranger", "session"))).status,
    ).toBe(403);
    // A lapsed lease is no holder.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE ClaudeLogin SET leaseUntil = 1");
    });
    expect((await holding(person)).body).toEqual({ kept: true, holder: null });
  });

  it("has one holder: another hears only until when, and takes it once the lease lapses", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    const until = Date.now() + 60_000;
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE ClaudeLogin SET holder = 'another-start', holderAgent = 999, leaseUntil = ?",
        until,
      );
    });
    const held = await ask(BOOT_2);
    // Until when, and never who.
    expect(held).toEqual({ kind: "held", until });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE ClaudeLogin SET leaseUntil = 1");
    });
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given" });
    expect(await row()).toMatchObject({
      holder: BOOT_2,
      holderAgent: ACCOUNTS.agent,
    });
  });

  it("is held by a container start, not by its agent: another start of the same agent waits, then takes it from the first", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given", generation: 1 });
    // The same agent's next start (a renew, while the old container lives) hears only until when.
    expect(await ask(BOOT_2)).toMatchObject({ kind: "held" });
    // Once the first start's lease lapses, the second takes it; the first is lost on renew and on PUT,
    // and asking again gets it nothing.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE ClaudeLogin SET leaseUntil = 1");
    });
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given", generation: 1 });
    expect(await renew(1, SEED_A, BOOT_1)).toEqual({ kind: "lost" });
    expect(await put(1, "b1.first-start", 2_000, BOOT_1)).toEqual({
      kind: "lost",
    });
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    // The first start letting go does nothing to the second's lease.
    expect(await release(BOOT_1)).toBe(204);
    expect(await renew(1, SEED_A, BOOT_2)).toMatchObject({ kind: "held" });
    expect(await row()).toMatchObject({ holder: BOOT_2, box: SEED_A.box });
  });

  it("is given to each container start once, however many starts come between", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    expect(await release(BOOT_1)).toBe(204);
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given" });
    expect(await release(BOOT_2)).toBe(204);
    // A, then B, then A again: A was given it already.
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    expect(await ask(BOOT_3)).toMatchObject({ kind: "given" });
  });

  it("keeps a refreshed pair only from the holder of its generation, and only if it's later", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ generation: 1 });
    expect(await put(1, "b1.refreshed", 2_000)).toMatchObject({
      kind: "held",
      kept: true,
    });
    expect(await put(1, "b1.older", 1_500)).toMatchObject({
      kind: "held",
      kept: false,
    });
    expect(await put(2, "b1.wrong-generation", 3_000)).toEqual({
      kind: "lost",
    });
    expect(await renew(1)).toMatchObject({ kind: "held", kept: false });
    expect(await row()).toMatchObject({
      box: "b1.refreshed",
      expiresAt: 2_000,
    });
  });

  it("re-seeds from a new CLAUDE_LOGIN before the lease, so the old holder can't put the old chain back", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ generation: 1 });
    expect(await put(1, "b1.refreshed", 2_000)).toMatchObject({ kept: true });
    // The owner sets a new CLAUDE_LOGIN: the next call carries its digest. The old holder's renewal is lost,
    // though the new seed expires earlier than the refreshed pair it replaces.
    expect(await renew(1, SEED_B)).toEqual({ kind: "lost" });
    expect(await row()).toMatchObject({
      box: SEED_B.box,
      seed: SEED_B.seed,
      generation: 2,
      holder: null,
    });
    // Its refresh of the old chain isn't kept, nor is the new seed given to the start that had the old one.
    expect(
      (
        await call(await engine(), "PUT", "/claude-login", {
          seed: SEED_B,
          boot: BOOT_1,
          generation: 1,
          box: "b1.old-chain",
          expiresAt: 5_000,
        })
      ).body,
    ).toEqual({ kind: "lost" });
    expect(await ask(BOOT_1, SEED_B)).toEqual({ kind: "refused" });
    expect(await ask(BOOT_3, SEED_B)).toMatchObject({
      kind: "given",
      box: SEED_B.box,
      generation: 2,
    });
  });

  it("cuts the holder at its next call once Remote Control is off or the agent is stopped, letting the lease go", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    await remoteControl(false);
    expect(await renew(1)).toEqual({ kind: "refused" });
    expect((await row())?.holder).toBe(null);

    await remoteControl(true);
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given" });
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Account SET retiredAt = 1 WHERE accountId = ?",
        ACCOUNTS.agent,
      );
    });
    expect(await put(1, "b1.refreshed", 2_000)).toEqual({ kind: "refused" });
    expect(await row()).toMatchObject({ holder: null, box: SEED_A.box });
  });

  it("isn't given under a Remote Control anyone but the login's person turned on", async () => {
    await world();
    await remoteControl(true, ACCOUNTS.admin);
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    // Refused before it's seeded: nothing kept, nobody holding.
    expect(await row()).toBeUndefined();
    await remoteControl(false);
    await remoteControl(true);
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given" });
  });

  it("remembers a start that keeps calling, however long it lives", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    const DAY = 24 * 3_600_000;
    const age = (days: number) =>
      runInDurableObject(stubOf("person"), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE ClaudeLoginBoot SET at = ? WHERE boot = ?",
          Date.now() - days * DAY,
          BOOT_1,
        );
      });
    // Weeks in: its renewals keep it remembered, so it isn't given the pair again once it lets go.
    await age(29);
    expect(await renew(1)).toMatchObject({ kind: "held" });
    await age(29);
    expect(await release(BOOT_1)).toBe(204);
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    // Silent past BOOTS_KEPT_MS, it's forgotten: from there, the network block alone keeps it once.
    await age(31);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
  });

  it("lets the lease go when its holder's session ends", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    expect(await release(BOOT_1)).toBe(204);
    expect(await row()).toMatchObject({
      holder: null,
      holderAgent: null,
      leaseUntil: null,
    });
  });

  it("isn't kept for any account but the one the deployment names", async () => {
    await world();
    await remoteControl(true);
    // The stranger's object: CLAUDE_LOGIN_ACCOUNT is the person's.
    const response = await stubOf("stranger").fetch(
      "https://auth/claude-login",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (await engine()) },
        body: JSON.stringify({ seed: SEED_A, boot: BOOT_1 }),
      },
    );
    expect(await response.json()).toEqual({ kind: "refused" });
  });
});
