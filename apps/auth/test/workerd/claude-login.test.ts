// The Remote Control login's standing at the owner's object (program projects/keys/notebooks/codespace-secrets.md,
// "The login"): whether the agent the engine's claim names may hold its person's login now, and whose; and the
// one-time carry of the old store's login (ClaudeLogin), only while its person is a site administrator,
// its lease only to the caller's own start. auth only ever sees boxes, so these are stand-in strings.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as AccountSql from "../../src/account/account-sql.ts";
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

const standing = async (carry: boolean, boot: string | null = BOOT_1) =>
  (
    await call(await engine(), "POST", "/claude-login/standing", {
      carry,
      boot,
    })
  ).body;

/** The old store's row, as the live login is kept before the carry. */
async function oldLogin(holder: string | null): Promise<void> {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    ClaudeSql.putLogin(state.storage.sql, {
      accountId: ACCOUNTS.person,
      box: "b1.old-login",
      expiresAt: 5_000,
      seed: "a".repeat(64),
      generation: 7,
      holder,
      holderAgent: holder === null ? null : ACCOUNTS.agent,
      leaseUntil: holder === null ? null : Date.now() + 60_000,
      updatedAt: Date.now(),
    });
  });
}

async function siteAdmin(on: boolean): Promise<void> {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    AccountSql.update(state.storage.sql, {
      accountId: ACCOUNTS.person,
      siteAdmin: on,
    });
  });
}

const row = () =>
  runInDurableObject(stubOf("person"), (_i, state) =>
    ClaudeSql.selectLogin(state.storage.sql, ACCOUNTS.person),
  );

describe("the Remote Control login's standing", () => {
  it("lets the agent hold its person's login only with Remote Control turned on by that person", async () => {
    await world();
    expect(await standing(false)).toEqual({
      may: false,
      agent: { agentId: ACCOUNTS.agent, personId: ACCOUNTS.person },
    });
    await remoteControl(true, ACCOUNTS.stranger);
    expect(await standing(false)).toMatchObject({ may: false });
    await remoteControl(true);
    expect(await standing(false)).toEqual({
      may: true,
      agentId: ACCOUNTS.agent,
      personId: ACCOUNTS.person,
      old: false,
      carry: null,
    });
    await remoteControl(false);
    expect(await standing(false)).toMatchObject({ may: false });
  });

  it("hands the old store's login to carry only while its person is a site administrator, its lease only to the holder's own start", async () => {
    await world();
    await remoteControl(true);
    await oldLogin(BOOT_1);
    // Without carry: only that there's one.
    expect(await standing(false)).toMatchObject({
      may: true,
      old: true,
      carry: null,
    });
    // Not a site administrator: no carry.
    expect(await standing(true)).toMatchObject({
      may: true,
      old: true,
      carry: null,
    });
    await siteAdmin(true);
    const carried = await standing(true, BOOT_1);
    expect(carried).toMatchObject({
      may: true,
      personId: ACCOUNTS.person,
      carry: {
        box: "b1.old-login",
        expiresAt: 5_000,
        generation: 7,
        holder: { boot: BOOT_1, agentId: ACCOUNTS.agent },
      },
    });
    // Another start of the agent: the login, never the lease.
    expect(await standing(true, BOOT_2)).toMatchObject({
      carry: { generation: 7, holder: null },
    });
  });

  it("forgets the old store's login for a standing agent only", async () => {
    await world();
    await oldLogin(null);
    const refused = await call(await engine(), "DELETE", "/claude-login/old");
    expect(refused.status).toBe(403);
    expect(await row()).toBeDefined();
    await remoteControl(true);
    const done = await call(await engine(), "DELETE", "/claude-login/old");
    expect(done.status).toBe(204);
    expect(await row()).toBeUndefined();
    expect(await standing(false)).toMatchObject({ old: false });
  });
});
