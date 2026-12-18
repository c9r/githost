// The Remote Control login's standing at the owner's object (program projects/keys/notebooks/codespace-secrets.md,
// "The login"): whether the agent the engine's claim names may hold its person's login now, and whose. The old
// store and its routes are gone.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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

const standing = async () =>
  (await call(await engine(), "POST", "/claude-login/standing")).body;

describe("the Remote Control login's standing", () => {
  it("lets the agent hold its person's login only with Remote Control turned on by that person", async () => {
    await world();
    expect(await standing()).toEqual({
      may: false,
      agent: { agentId: ACCOUNTS.agent, personId: ACCOUNTS.person },
    });
    await remoteControl(true, ACCOUNTS.stranger);
    expect(await standing()).toMatchObject({ may: false });
    await remoteControl(true);
    expect(await standing()).toEqual({
      may: true,
      agentId: ACCOUNTS.agent,
      personId: ACCOUNTS.person,
    });
    await remoteControl(false);
    expect(await standing()).toMatchObject({ may: false });
  });

  it("answers as removed for the old store's routes", async () => {
    await world();
    await remoteControl(true);
    for (const [method, path] of [
      ["GET", "/claude-login"],
      ["DELETE", "/claude-login/old"],
    ] as const)
      expect((await call(await engine(), method, path)).status).toBe(404);
  });
});
