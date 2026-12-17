// The owner's claude.ai sign-in, kept for the one opted-in agent container that holds it under Remote Control
// (program projects/keys/notebooks/claude-login.md): set by a person who administers this githost, sealed and never
// answered back; given once per container start, to one holder at a time, only while the agent stands and the person
// who set it turned its Remote Control on; a refreshed pair kept only from the holder and only if later; a new login
// given to the holder once, without a restart; a forgotten one gone. auth only ever sees boxes, so the pairs here are
// made up, and the engine's boxes stand-in strings.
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

const BOOT_1 = "11111111-1111-4111-8111-111111111111";
const BOOT_2 = "22222222-2222-4222-8222-222222222222";
const BOOT_3 = "33333333-3333-4333-8333-333333333333";

/** A made-up pair, as Claude Code's .credentials.json has it: nothing here is a real sign-in. */
const PAIR_A = {
  accessToken: "sk-ant-oat01-stand-in-access-a",
  refreshToken: "sk-ant-ort01-stand-in-refresh-a",
  expiresAt: 1_000,
  scopes: ["user:inference"],
};
const PAIR_B = {
  accessToken: "sk-ant-oat01-stand-in-access-b",
  refreshToken: "sk-ant-ort01-stand-in-refresh-b",
  expiresAt: 900,
};

async function world(seeded = true): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  // The person administers this githost, as the owner does githost.ai: only an administrator keeps a sign-in.
  await runInDurableObject(stubOf("person"), (_i, state) => {
    state.storage.sql.exec(
      "UPDATE Account SET siteAdmin = 1 WHERE accountId = ?",
      ACCOUNTS.person,
    );
  });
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
  if (seeded) expect((await setLogin(PAIR_A)).status).toBe(200);
}

/** The person sets the sign-in, as `.credentials.json`'s text. */
const setLogin = async (pair: object, as: "person" | "admin" = "person") =>
  call(await principalSeal(as, "full"), "PUT", "/claude-login/seed", {
    login: JSON.stringify({ claudeAiOauth: pair }),
  });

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

const ask = async (boot: string) =>
  (await call(await engine(), "POST", "/claude-login", { boot })).body;

const renew = async (generation: number, boot = BOOT_1) =>
  (
    await call(await engine(), "POST", "/claude-login/lease", {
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
 * Turn the agent's Remote Control on or off, on by `by`: the person who set the login (the test's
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
  it("is set by an administrator who is the account, sealed, and never answered back", async () => {
    await world(false);
    const set = await setLogin(PAIR_A);
    expect(set.status).toBe(200);
    expect(set.body).toEqual({
      setBy: ACCOUNTS.person,
      setAt: expect.any(Number) as unknown,
      generation: 1,
    });
    // Neither the answer nor the row holds the pair: only a box sealed to the engine.
    expect(set.text).not.toContain(PAIR_A.accessToken);
    const kept = await row();
    expect(kept).toMatchObject({ setBy: ACCOUNTS.person, generation: 1 });
    expect(JSON.stringify(kept)).not.toContain(PAIR_A.refreshToken);
    // Another administrator isn't this account, nor an owner of it.
    expect((await setLogin(PAIR_B, "admin")).status).toBe(403);
    // Not on a session's credential, nor by the agent.
    for (const bearer of [
      await principalSeal("person", "session", true),
      await principalSeal("agent", "full"),
    ])
      expect(
        (
          await call(bearer, "PUT", "/claude-login/seed", {
            login: { claudeAiOauth: PAIR_B },
          })
        ).status,
      ).toBe(403);
    // A login that isn't one is refused without being repeated.
    const bad = await call(
      await principalSeal("person", "full"),
      "PUT",
      "/claude-login/seed",
      { login: '{"claudeAiOauth": {"accessToken": "sk-ant-oat01-stand-in-x"' },
    );
    expect(bad.status).toBe(422);
    expect(bad.text).not.toContain("stand-in-x");
    // Its setting is in the account's record, by whom, never what.
    const audit = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec<{ who: number; after: string }>(
          "SELECT json_extract(entry, '$.who.id') AS who, json_extract(entry, '$.after') AS after " +
            "FROM audit_log WHERE json_extract(entry, '$.what') = 'claude-login'",
        )
        .toArray(),
    );
    expect(audit).toEqual([
      { who: ACCOUNTS.person, after: '{"generation":1}' },
    ]);
  });

  it("is given only to an opted-in agent's container, once per container start", async () => {
    await world();
    // Not opted in: nothing.
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    await remoteControl(true);
    const given = await ask(BOOT_1);
    expect(given).toMatchObject({
      kind: "given",
      box: (await row())?.box,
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
          { boot: BOOT_3 },
        )
      ).status,
    ).toBe(403);
  });

  it("isn't given where none is kept", async () => {
    await world(false);
    await remoteControl(true);
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    expect(await row()).toBeUndefined();
  });

  it("tells the owner's own people who set it and which agent holds the lease, and nobody else", async () => {
    await world(false);
    const holding = async (bearer: string) =>
      await call(bearer, "GET", "/claude-login");
    const person = await principalSeal("person", "session");
    // Nothing kept yet: no holder.
    expect((await holding(person)).body).toEqual({ kept: false, holder: null });
    expect((await setLogin(PAIR_A)).status).toBe(200);
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    const held = await holding(person);
    expect(held.body).toMatchObject({
      kept: true,
      setBy: ACCOUNTS.person,
      generation: 1,
      holder: { agentId: ACCOUNTS.agent },
    });
    // Never anything of the pair.
    expect(held.text).not.toContain(String((await row())?.box));
    expect(held.text).not.toContain(PAIR_A.accessToken);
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
    expect((await holding(person)).body).toMatchObject({
      kept: true,
      holder: null,
    });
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
    // Until when, and never who.
    expect(await ask(BOOT_2)).toEqual({ kind: "held", until });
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
    const box = (await row())?.box;
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given", generation: 1 });
    expect(await ask(BOOT_2)).toMatchObject({ kind: "held" });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE ClaudeLogin SET leaseUntil = 1");
    });
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given", generation: 1 });
    expect(await renew(1, BOOT_1)).toEqual({ kind: "lost" });
    expect(await put(1, "b1.first-start", 2_000, BOOT_1)).toEqual({
      kind: "lost",
    });
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    expect(await release(BOOT_1)).toBe(204);
    expect(await renew(1, BOOT_2)).toMatchObject({ kind: "held" });
    expect(await row()).toMatchObject({ holder: BOOT_2, box });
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

  it("gives a new login to the start holding the lease once, at its next call, and never keeps the old chain", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ generation: 1 });
    expect(await put(1, "b1.refreshed", 2_000)).toMatchObject({ kept: true });
    // The person sets a new login, though it expires earlier than the refreshed pair it replaces.
    expect((await setLogin(PAIR_B)).body).toMatchObject({ generation: 2 });
    const box = (await row())?.box;
    expect(await row()).toMatchObject({ generation: 2, holder: BOOT_1 });
    // The holder's PUT of the old chain isn't kept: it's given the new one instead, and the lease goes on.
    expect(await put(1, "b1.old-chain", 5_000)).toMatchObject({
      kind: "reseeded",
      box,
      generation: 2,
    });
    expect(await row()).toMatchObject({ box, generation: 2, holder: BOOT_1 });
    expect(await renew(2)).toMatchObject({ kind: "held" });
    // Asked again for the generation it was given: someone else in its container took it. Lost, let go, audited.
    expect(await renew(1)).toEqual({ kind: "lost" });
    expect(await row()).toMatchObject({ holder: null, generation: 2 });
    const again = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'claude-login' " +
            "AND json_extract(entry, '$.after.again') = 1",
        )
        .toArray(),
    );
    expect(again).toHaveLength(1);
    // And no start that had a login is given one by asking.
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    expect(await ask(BOOT_3)).toMatchObject({ kind: "given", generation: 2 });
  });

  it("gives a new login on a renewal too, to the holder alone", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ generation: 1 });
    expect((await setLogin(PAIR_B)).status).toBe(200);
    // Another start of the same agent isn't the holder: it gets nothing of the new one.
    expect(await renew(1, BOOT_2)).toEqual({ kind: "lost" });
    expect(await renew(1)).toMatchObject({ kind: "reseeded", generation: 2 });
  });

  it("is gone for its holder once its person forgets it", async () => {
    await world();
    await remoteControl(true);
    expect(await ask(BOOT_1)).toMatchObject({ kind: "given" });
    const forget = await call(
      await principalSeal("person", "full"),
      "DELETE",
      "/claude-login/seed",
    );
    expect(forget.status).toBe(204);
    expect(await renew(1)).toEqual({ kind: "gone" });
    expect(await put(1, "b1.refreshed", 2_000)).toEqual({ kind: "gone" });
    expect(await ask(BOOT_2)).toEqual({ kind: "refused" });
    expect(await row()).toBeUndefined();
  });

  it("cuts the holder at its next call once Remote Control is off or the agent is stopped, letting the lease go", async () => {
    await world();
    await remoteControl(true);
    const box = (await row())?.box;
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
    expect(await put(1, "b1.refreshed", 2_000, BOOT_2)).toEqual({
      kind: "refused",
    });
    expect(await row()).toMatchObject({ holder: null, box });
  });

  it("isn't given under a Remote Control anyone but the person who set it turned on", async () => {
    await world();
    // Another person who may start the agent (the administrator), not the login's setter.
    await remoteControl(true, ACCOUNTS.admin);
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    expect((await row())?.holder).toBe(null);
    await remoteControl(false);
    await remoteControl(true);
    expect(await ask(BOOT_2)).toMatchObject({ kind: "given" });
    // Someone else setting a new login takes it from the old setter's Remote Control.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE ClaudeLogin SET setBy = ?",
        ACCOUNTS.admin,
      );
    });
    expect(await renew(1, BOOT_2)).toEqual({ kind: "refused" });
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
    await age(29);
    expect(await renew(1)).toMatchObject({ kind: "held" });
    await age(29);
    expect(await release(BOOT_1)).toBe(204);
    expect(await ask(BOOT_1)).toEqual({ kind: "refused" });
    // Silent past BOOTS_KEPT_MS, it's forgotten.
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

  it("isn't given at an account that keeps none", async () => {
    await world();
    await remoteControl(true);
    // The stranger's object keeps no sign-in.
    const response = await stubOf("stranger").fetch(
      "https://auth/claude-login",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (await engine()) },
        body: JSON.stringify({ boot: BOOT_1 }),
      },
    );
    expect(await response.json()).toEqual({ kind: "refused" });
  });
});
