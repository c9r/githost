// Runners beyond their fixtures: a registered runner's credential to its seal, which carries only
// its row's values; removal stopping it at once; the cap; an organization's owners and members; a
// pick weighing load, and refusing a caller acting for another agent; and each route's calls counted
// against its row in routes.ts.
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as ClaudeSql from "../../src/claude/claude-sql.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import type { Env } from "../../src/cloudflare.ts";
import * as Credential from "../../src/credential/credential.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as Runner from "../../src/runner/runner.ts";
import * as RunnerOps from "../../src/runner/runner-ops.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";

/** The world: the organization, its first owner the person (who owns the agent), and a stranger. */
async function world(): Promise<void> {
  await makeWorld(RUNNER_FIXTURES.registerOrg);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
}

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** A call to one of the world's Accounts with `bearer`, answered as status and JSON. */
async function call(
  account: FixtureAccount,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS[account] }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** The ids of a GET /runners answer's runners, in order. */
function idsOf(list: unknown): unknown[] {
  const runners = field(list, "runners");
  if (!Array.isArray(runners)) throw new Error("no runners");
  return runners.map((r: unknown) => field(r, "id"));
}

function field(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null)
    throw new Error("not an object: " + JSON.stringify(value));
  return Reflect.get(value, name);
}

/** Register a runner at `account` as `as`: its id and credential. */
async function register(
  account: FixtureAccount,
  as: FixtureAccount,
  name = "laptop",
): Promise<{ id: string; token: string }> {
  const answer = await call(account, await seal(as), "POST", "/runners", {
    name,
    kind: "local",
    capacity: null,
  });
  expect(answer.status).toBe(201);
  const id = field(field(answer.body, "runner"), "id");
  const token = field(answer.body, "token");
  if (typeof id !== "string" || typeof token !== "string")
    throw new Error(JSON.stringify(answer.body));
  return { id, token };
}

/** Open a runner's seal as repo, its audience, would. */
async function openAsRepo(text: string): Promise<unknown> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", { headers: { Authorization: "Bearer " + text } }),
    { keys, self: "repo" },
  );
  return opened?.claims;
}

function inAccount<R>(
  account: FixtureAccount,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS[account] }),
    ),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** The runner/removed messages queued at `account`, their payloads in order. */
function removedQueued(account: FixtureAccount): Promise<unknown[]> {
  return inAccount(account, (context) =>
    context.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'runner/removed' ORDER BY messageId",
      )
      .toArray()
      .map((r): unknown => JSON.parse(r.payload)),
  );
}

/** `namespace`, its objects answering every fetch with `status`. */
function answering(
  namespace: DurableObjectNamespace,
  status: number,
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return () =>
              Promise.resolve(
                Response.json({ type: "not-found", message: "No" }, { status }),
              );
          },
        });
    },
  });
}

describe("a runner's credential", () => {
  it("verifies to a seal for repo naming its runner, its owner and its one queue", async () => {
    await world();
    const { id, token } = await register("person", "person");
    expect(token).toMatch(/^ghn_[A-Za-z0-9_-]{43}\.1\.101$/);
    const answer = await call("person", token, "POST", "/runner/verify", null);
    expect(answer.status).toBe(200);
    expect(field(answer.body, "runner")).toBe(id);
    expect(field(answer.body, "ownerId")).toBe(ACCOUNTS.person);
    const sealText = field(answer.body, "seal");
    if (typeof sealText !== "string") throw new Error("no seal");
    expect(await openAsRepo(sealText)).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });
  });

  it("carries only its row's values, whatever the request names", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const answer = await call("person", token, "POST", "/runner/verify", {
      queues: [id, "r-other"],
      owner: ACCOUNTS.stranger,
      runner: "r-other",
    });
    expect(answer.status).toBe(200);
    const sealText = field(answer.body, "seal");
    if (typeof sealText !== "string") throw new Error("no seal");
    expect(await openAsRepo(sealText)).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });
  });

  it("an organization's names the organization as owner, not the owner who registered it", async () => {
    await world();
    const { id, token } = await register("org", "person");
    const answer = await call("org", token, "POST", "/runner/verify", null);
    expect(answer.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.org });
  });

  it("stops at once when its runner is removed", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const removed = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    const answer = await call("person", token, "POST", "/runner/verify", null);
    expect(answer).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
  });

  it("is removed with its queue's revoke queued once, which auth sends on its runner-removed seal", async () => {
    await world();
    const { id } = await register("person", "person");
    const removed = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    expect(await removedQueued("person")).toEqual([
      { type: "runner/removed", runnerId: id },
    ]);
    // Removed again: no such runner, and nothing more queued.
    const again = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(again.status).toBe(404);
    expect(await removedQueued("person")).toHaveLength(1);
    await runDurableObjectAlarm(stubOf("person"));
    const sent = await sentTo(env.RunnerQueueDomain, "r" + id);
    expect(sent.map((s) => s.method + " " + s.path)).toEqual(["POST /revoke"]);
    expect(
      await openAsRepo((sent[0]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      kind: "service",
      purpose: "runner-removed",
      acting: { kind: "for", id: ACCOUNTS.person },
    });
    expect(await removedQueued("person")).toEqual([]);
  });

  it("auth closes a removed computer's queue until it's closed: a revoke that fails is tried again", async () => {
    await world();
    const { id } = await register("org", "person");
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("r" + id),
      async (_instance, state) => {
        await state.storage.put("revokeDown", true);
      },
    );
    const removed = await call(
      "org",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    await runDurableObjectAlarm(stubOf("org"));
    // The queue answered 503: its successor waits with backoff.
    const waiting = await inAccount("org", (context) =>
      context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'runner/removed'",
        )
        .toArray(),
    );
    expect(waiting.map((r): unknown => JSON.parse(r.payload))).toEqual([
      { type: "runner/removed", runnerId: id, attempt: 1 },
    ]);
    expect(waiting[0]?.scheduled ?? 0).toBeGreaterThan(Date.now());
    await inAccount("org", (context) => {
      context.sql.exec(
        "UPDATE actor_queue SET scheduled = ? WHERE type = 'runner/removed'",
        Date.now() - 1,
      );
    });
    await runDurableObjectAlarm(stubOf("org"));
    const sent = await sentTo(env.RunnerQueueDomain, "r" + id);
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /revoke",
      "POST /revoke",
    ]);
    expect(
      await openAsRepo((sent[1]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      purpose: "runner-removed",
      acting: { kind: "for", id: ACCOUNTS.org },
    });
    expect(await removedQueued("org")).toEqual([]);
  });

  it("closes its queue harmlessly when the message runs twice, and lets go of a queue that isn't there", async () => {
    await world();
    const { id } = await register("person", "person");
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    await inAccount("person", async (context) => {
      context.sql.exec("DELETE FROM actor_queue WHERE type = 'runner/removed'");
      const message = { type: "runner/removed" as const, runnerId: id };
      await RunnerOps.closeQueue(context, message);
      await RunnerOps.closeQueue(context, message);
    });
    expect(
      (await sentTo(env.RunnerQueueDomain, "r" + id)).map((s) => s.path),
    ).toEqual(["/revoke", "/revoke"]);
    expect(await removedQueued("person")).toEqual([]);
    // A 404 (no queue there) has nothing to close: nothing is tried again.
    await inAccount("person", async (context) => {
      await RunnerOps.closeQueue(
        {
          ...context,
          env: {
            ...context.env,
            RunnerQueueDomain: answering(context.env.RunnerQueueDomain, 404),
          },
        },
        { type: "runner/removed", runnerId: id },
      );
    });
    expect(await removedQueued("person")).toEqual([]);
  });

  it("is refused at another account, its tail changed to that account's id", async () => {
    await world();
    const { token } = await register("person", "person");
    const swapped = token.replace(/\.\d+$/, "." + String(ACCOUNTS.stranger));
    const answer = await call(
      "stranger",
      swapped,
      "POST",
      "/runner/verify",
      null,
    );
    expect(answer.status).toBe(401);
    const strangers = await inAccount("stranger", (context) =>
      RunnerSql.listLive(context.sql, ACCOUNTS.stranger),
    );
    expect(strangers).toEqual([]);
  });

  it("is registered, sized and removed by the person, never a connector acting for them", async () => {
    await world();
    const connector = await principalSeal("person", "session", true);
    const made = await call("person", connector, "POST", "/runners", {
      name: "laptop",
      kind: "local",
      capacity: null,
    });
    expect(made.status).toBe(403);
    const { id } = await register("person", "person");
    for (const [method, path, body] of [
      ["PUT", "/runners/" + id + "/capacity", { capacity: 2 }],
      ["DELETE", "/runners/" + id, null],
    ] as const)
      expect((await call("person", connector, method, path, body)).status).toBe(
        403,
      );
  });

  it("is registered, sized and removed by a full credential, never a fine-grained token", async () => {
    await world();
    const narrow = await principalSeal("person", "fine-grained");
    const made = await call("person", narrow, "POST", "/runners", {
      name: "laptop",
      kind: "local",
      capacity: null,
    });
    expect(made.status).toBe(403);
    const { id } = await register("person", "person");
    for (const [method, path, body] of [
      ["PUT", "/runners/" + id + "/capacity", { capacity: 2 }],
      ["DELETE", "/runners/" + id, null],
    ] as const)
      expect((await call("person", narrow, method, path, body)).status).toBe(
        403,
      );
  });

  it("changes no runner and picks none once its owner retired", async () => {
    await world();
    const { id } = await register("person", "person");
    await inAccount("person", (context) => {
      AccountSql.update(context.sql, {
        accountId: ACCOUNTS.person,
        retiredAt: Date.now(),
      });
    });
    const sized = await call(
      "person",
      await seal("person"),
      "PUT",
      "/runners/" + id + "/capacity",
      { capacity: 2 },
    );
    expect(sized.status).toBe(403);
  });

  for (const field of ["revokedAt", "retiredAt"] as const)
    it(`is refused once its owner is ${field === "revokedAt" ? "revoked" : "retired"}`, async () => {
      await world();
      const { token } = await register("person", "person");
      await inAccount("person", (context) => {
        AccountSql.update(context.sql, {
          accountId: ACCOUNTS.person,
          [field]: Date.now(),
        });
      });
      const answer = await call(
        "person",
        token,
        "POST",
        "/runner/verify",
        null,
      );
      expect(answer.status).toBe(401);
    });

  it("is touched once a minute at most", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const ref = { accountId: ACCOUNTS.person, id };
    await call("person", token, "POST", "/runner/verify", null);
    const first = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, ref),
    );
    await call("person", token, "POST", "/runner/verify", null);
    const second = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, ref),
    );
    expect(first?.lastUsedAt).toEqual(expect.any(Number));
    expect(second?.lastUsedAt).toBe(first?.lastUsedAt);
    expect(Runner.SEEN_MS).toBe(60_000);
  });

  it("is kept only as its hash", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const row = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, { accountId: ACCOUNTS.person, id }),
    );
    expect(row?.hash).toBe(await Credential.hash(token));
    expect(JSON.stringify(row)).not.toContain(token.slice(4, 47));
  });
});

describe("a runner removing itself", () => {
  /** The runner's row, removed or not. */
  const rowOf = (account: FixtureAccount, id: string) =>
    inAccount(account, (c) =>
      RunnerSql.select(c.sql, { accountId: ACCOUNTS[account], id }),
    );

  const verify = async (
    account: FixtureAccount,
    token: string,
  ): Promise<number> =>
    (await call(account, token, "POST", "/runner/verify", null)).status;

  it("answers 204, then the one 401, and is recorded as removed by itself", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const left = await call("person", token, "POST", "/runner/leave", null);
    expect(left).toEqual({ status: 204, body: null });
    expect(await rowOf("person", id)).toMatchObject({
      revokedAt: expect.any(Number) as number,
      revokedBy: "self",
    });
    const again = await call("person", token, "POST", "/runner/leave", null);
    expect(again).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
    expect(await verify("person", token)).toBe(401);
    // Its queue is closed as after the owner's removal, once: the refused second call queues nothing.
    expect(await removedQueued("person")).toEqual([
      { type: "runner/removed", runnerId: id },
    ]);
  });

  it("is recorded as removed by its owner when the owner removes it", async () => {
    await world();
    const { id } = await register("person", "person");
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(await rowOf("person", id)).toMatchObject({
      revokedAt: expect.any(Number) as number,
      revokedBy: "owner",
    });
  });

  it("lists a computer removed in the last 30 days apart, with who removed it, and none older", async () => {
    await world();
    const left = await register("person", "person", "left-box");
    const kept = await register("person", "person", "kept-box");
    const old = await register("person", "person", "old-box");
    const owner = await seal("person");
    await call("person", left.token, "POST", "/runner/leave", null);
    await call("person", owner, "DELETE", "/runners/" + old.id, null);
    // Removed 31 days ago.
    await inAccount("person", (c) =>
      c.sql.exec(
        "UPDATE Runner SET revokedAt = ? WHERE id = ?",
        Date.now() - 31 * 24 * 60 * 60 * 1000,
        old.id,
      ),
    );
    const list = await call("person", owner, "GET", "/runners", null);
    expect(list.status).toBe(200);
    const body = list.body as {
      runners: { id: string }[];
      removed: { id: string; revokedBy: string; revokedAt: number }[];
    };
    expect(body.runners.map((r) => r.id)).toEqual([kept.id]);
    expect(body.removed).toEqual([
      expect.objectContaining({
        id: left.id,
        revokedBy: "self",
        revokedAt: expect.any(Number) as number,
      }),
    ]);
  });

  it("ends only its own runner, whatever the request names", async () => {
    await world();
    const a = await register("person", "person", "a-box");
    const b = await register("person", "person", "b-box");
    const left = await call("person", a.token, "POST", "/runner/leave", {
      id: b.id,
      runner: b.id,
    });
    expect(left.status).toBe(204);
    expect((await rowOf("person", a.id))?.revokedBy).toBe("self");
    expect(await rowOf("person", b.id)).toMatchObject({
      revokedAt: null,
      revokedBy: null,
    });
    expect(await verify("person", b.token)).toBe(200);
  });

  it("does nothing to another account's runner with its tail changed to that account's id", async () => {
    await world();
    const a = await register("person", "person");
    const b = await register("stranger", "stranger");
    const swapped = a.token.replace(/\.\d+$/, "." + String(ACCOUNTS.stranger));
    const left = await call("stranger", swapped, "POST", "/runner/leave", null);
    expect(left.status).toBe(401);
    expect((await rowOf("stranger", b.id))?.revokedAt).toBeNull();
    expect((await rowOf("person", a.id))?.revokedAt).toBeNull();
    expect(await verify("stranger", b.token)).toBe(200);
    expect(await verify("person", a.token)).toBe(200);
  });

  it("refuses a credential one character off, changing nothing", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const at = 10;
    const off =
      token.slice(0, at) +
      (token[at] === "A" ? "B" : "A") +
      token.slice(at + 1);
    expect(off).not.toBe(token);
    const left = await call("person", off, "POST", "/runner/leave", null);
    expect(left).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
    expect((await rowOf("person", id))?.revokedAt).toBeNull();
    expect(await verify("person", token)).toBe(200);
  });

  it("takes no person's sign-in in place of the credential", async () => {
    await world();
    const { id } = await register("person", "person");
    const left = await call(
      "person",
      await seal("person"),
      "POST",
      "/runner/leave",
      null,
    );
    expect(left.status).toBe(401);
    expect((await rowOf("person", id))?.revokedAt).toBeNull();
  });

  for (const field of ["revokedAt", "retiredAt"] as const)
    it(`is refused once its owner is ${field === "revokedAt" ? "revoked" : "retired"}, changing nothing`, async () => {
      await world();
      const { id, token } = await register("person", "person");
      await inAccount("person", (context) => {
        AccountSql.update(context.sql, {
          accountId: ACCOUNTS.person,
          [field]: Date.now(),
        });
      });
      const left = await call("person", token, "POST", "/runner/leave", null);
      expect(left).toEqual({
        status: 401,
        body: { type: "bad_credentials", message: "Bad credentials" },
      });
      expect(await rowOf("person", id)).toMatchObject({
        revokedAt: null,
        revokedBy: null,
      });
    });
});

describe("an account's runners", () => {
  it("lists those not removed, by name, and reads only those", async () => {
    await world();
    const b = await register("person", "person", "b-box");
    const a = await register("person", "person", "a-box");
    const gone = await register("person", "person", "c-box");
    const person = await seal("person");
    await call("person", person, "DELETE", "/runners/" + gone.id, null);
    const list = await call("person", person, "GET", "/runners", null);
    expect(idsOf(list.body)).toEqual([a.id, b.id]);
    const read = await call(
      "person",
      person,
      "GET",
      "/runners/" + gone.id,
      null,
    );
    expect(read.status).toBe(404);
    const again = await call(
      "person",
      person,
      "DELETE",
      "/runners/" + gone.id,
      null,
    );
    expect(again.status).toBe(404);
    const resize = await call(
      "person",
      person,
      "PUT",
      "/runners/" + gone.id + "/capacity",
      { capacity: 2 },
    );
    expect(resize.status).toBe(404);
  });

  it("holds MAX_RUNNERS at most", async () => {
    await world();
    await inAccount("person", (context) => {
      for (let i = 0; i < Runner.MAX_RUNNERS; i++)
        RunnerSql.insert(context.sql, {
          accountId: ACCOUNTS.person,
          id: "full" + String(i),
          name: "n" + String(i),
          kind: "local",
          capacity: 1,
          hash: "h" + String(i),
          agentId: null,
          createdBy: ACCOUNTS.person,
        });
    });
    const answer = await call(
      "person",
      await seal("person"),
      "POST",
      "/runners",
      {
        name: "one more",
        kind: "local",
        capacity: null,
      },
    );
    expect(answer.status).toBe(422);
    expect(field(answer.body, "type")).toBe("too_many_runners");
  });

  it("refuses a bad name, kind or capacity", async () => {
    await world();
    const person = await seal("person");
    for (const body of [
      { name: " ", kind: "local", capacity: null },
      { name: "x".repeat(101), kind: "local", capacity: null },
      { name: "tab\there", kind: "local", capacity: null },
      { name: "box", kind: "cloud", capacity: null },
      { name: "box", kind: "local", capacity: 0 },
      { name: "box", kind: "local", capacity: 1.5 },
    ]) {
      const answer = await call("person", person, "POST", "/runners", body);
      expect(answer.status, JSON.stringify(body)).toBe(422);
    }
  });

  it("are no agent's: an agent registers none at its owner", async () => {
    await world();
    const agent = await seal("agent");
    const body = { name: "box", kind: "local", capacity: null };
    const atOwner = await call("person", agent, "POST", "/runners", body);
    expect(atOwner.status).toBe(403);
  });

  it("at an organization: its owners change them, its members read them, others neither", async () => {
    await world();
    const { id } = await register("org", "person");
    const stranger = await seal("stranger");
    const body = { name: "box", kind: "local", capacity: null };
    expect((await call("org", stranger, "GET", "/runners", null)).status).toBe(
      403,
    );
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    const list = await call("org", stranger, "GET", "/runners", null);
    expect(list.status).toBe(200);
    expect(idsOf(list.body)).toEqual([id]);
    expect((await call("org", stranger, "POST", "/runners", body)).status).toBe(
      403,
    );
    expect(
      (await call("org", stranger, "DELETE", "/runners/" + id, null)).status,
    ).toBe(403);
  });

  it("at an organization: whoever registered a computer adds to its list, whatever their role; an owner only removes", async () => {
    await world();
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    // Registered by someone who's a member now, not an owner.
    await inAccount("org", (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.org,
        id: "0123456789abcdef",
        name: "rack",
        kind: "local",
        capacity: 4,
        hash: "h-rack",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
        createdAt: Date.now(),
      });
    });
    const path = "/runners/0123456789abcdef/allowed/" + String(ACCOUNTS.agent);
    expect(
      (await call("org", await seal("person"), "PUT", path, null)).status,
    ).toBe(403);
    const added = await call("org", await seal("stranger"), "PUT", path, null);
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      allowed: [{ allowedId: ACCOUNTS.agent }],
    });
    expect(
      (await call("org", await seal("stranger"), "DELETE", path, null)).body,
    ).toMatchObject({ allowed: [] });
    await call("org", await seal("stranger"), "PUT", path, null);
    const removed = await call(
      "org",
      await seal("person"),
      "DELETE",
      path,
      null,
    );
    expect(removed.body).toMatchObject({ allowed: [] });
  });
});

describe("pick", () => {
  /** The person's pick for its agent, as auth's session start asks it. */
  async function pick(runner: string | null, forId = ACCOUNTS.agent) {
    return await call(
      "person",
      await serviceSeal("auth", "session", { for: forId }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner },
    );
  }

  /** Mark a runner seen `ago` ms ago, and put `live` agents' sessions on it. */
  async function standing(
    id: string,
    ago: number,
    live: number,
  ): Promise<void> {
    await inAccount("person", (context) => {
      const now = Date.now();
      RunnerSql.touch(
        context.sql,
        { accountId: ACCOUNTS.person, id },
        now - ago,
      );
      for (let i = 0; i < live; i++)
        RunnerSql.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId: 9_000_000 + i + id.length * 1000 + id.charCodeAt(0),
          runnerId: id,
          since: now,
        });
    });
  }

  it("takes the online runner with the most room, counting its placed sessions", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 3);
    await standing(b.id, 2000, 1);
    expect((await pick(null)).body).toMatchObject({
      picked: true,
      id: b.id,
      live: 1,
      online: true,
    });
    await inAccount("person", (context) => {
      for (let i = 0; i < 3; i++)
        RunnerSql.unplace(
          context.sql,
          ACCOUNTS.person,
          9_000_000 + i + a.id.length * 1000 + a.id.charCodeAt(0),
        );
    });
    expect((await pick(null)).body).toMatchObject({ id: a.id, live: 0 });
  });

  it("answers a named runner as it stands, and none for one removed, listing those it may start on", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 0);
    expect((await pick(b.id)).body).toMatchObject({
      picked: true,
      id: b.id,
      online: false,
    });
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + b.id,
      null,
    );
    expect((await pick(b.id)).body).toEqual({
      picked: false,
      why: "unknown",
      runners: [{ id: a.id, name: "a" }],
    });
    expect((await pick(null)).body).toMatchObject({ id: a.id });
  });

  it("takes a computer by its name, in any case, and refuses a name two share, with both ids", async () => {
    await world();
    const studio = await register("person", "person", "Studio laptop");
    expect((await pick("studio LAPTOP")).body).toMatchObject({
      picked: true,
      id: studio.id,
      name: "Studio laptop",
    });
    // An id first: a computer named as another's id is asked for by that id.
    const named = await register("person", "person", studio.id);
    expect((await pick(studio.id)).body).toMatchObject({ id: studio.id });
    expect(named.id).not.toBe(studio.id);
    const twin = await register("person", "person", "studio laptop");
    expect((await pick("Studio laptop")).body).toEqual({
      picked: false,
      why: "ambiguous",
      name: "Studio laptop",
      ids: [studio.id, twin.id].toSorted(),
    });
  });

  /** The pick for the agent, started by `by`. */
  async function pickBy(by: number, runner: string | null) {
    return await call(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by, runner },
    );
  }

  const allowed = async (
    as: FixtureAccount,
    method: "GET" | "PUT" | "DELETE",
    id: string,
    who?: number,
  ) =>
    await call(
      "person",
      await seal(as),
      method,
      "/runners/" +
        id +
        "/allowed" +
        (who === undefined ? "" : "/" + String(who)),
      null,
    );

  it("takes on a computer only whoever registered it and those on its list, named or not", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    const other = ACCOUNTS.agent;
    // The agent starting another, say: not on the list.
    const refused = (await pickBy(other, a.id)).body;
    expect(refused).toMatchObject({ picked: false, why: "not-allowed" });
    expect(refused).toMatchObject({ name: "a", owner: "mona" });
    expect((await pickBy(other, null)).body).toMatchObject({
      why: "not-allowed",
    });
    expect((await pickBy(ACCOUNTS.person, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });

    const added = await allowed("person", "PUT", a.id, other);
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      createdBy: ACCOUNTS.person,
      allowed: [{ allowedId: other, addedBy: ACCOUNTS.person }],
    });
    // Adding twice changes nothing.
    await allowed("person", "PUT", a.id, other);
    expect(
      field((await allowed("person", "GET", a.id)).body, "allowed"),
    ).toHaveLength(1);
    expect((await pickBy(other, a.id)).body).toMatchObject({ picked: true });
    expect((await pickBy(other, null)).body).toMatchObject({ id: a.id });

    // Off the list, it's refused again; each change is kept.
    expect((await allowed("person", "DELETE", a.id, other)).status).toBe(200);
    expect((await pickBy(other, a.id)).body).toMatchObject({
      why: "not-allowed",
    });
    const changes = await inAccount("person", (context) =>
      context.sql
        .exec(
          "SELECT allowedId, change, changedBy, through FROM RunnerAllowedChange ORDER BY seq",
        )
        .toArray(),
    );
    expect(changes).toEqual([
      {
        allowedId: other,
        change: "added",
        changedBy: ACCOUNTS.person,
        through: "session",
      },
      {
        allowedId: other,
        change: "removed",
        changedBy: ACCOUNTS.person,
        through: "session",
      },
    ]);
  });
  it("takes githost's own container when it's asked for by name, or says why there's none", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    // A computer with room is there, and the start still asks for the container.
    expect((await pickBy(ACCOUNTS.person, "githost")).body).toEqual({
      picked: false,
      why: "no-container",
      because: "no-key",
      owner: "mona",
      ownerType: "User",
    });
  });

  it("starts in githost's container on the owner's Codespaces secret alone, and only for an agent it's for", async () => {
    await world();
    const keys = env.KeysDomain.getByName("a" + String(ACCOUNTS.person));
    const answers = (value: object, down = false) =>
      runInDurableObject(keys, async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", down);
      });
    // Kept for this agent: the container, named or not, with no Claude key given to githost.
    await answers({ kept: true });
    for (const runner of ["githost", null])
      expect((await pickBy(ACCOUNTS.person, runner)).body).toMatchObject({
        picked: true,
        container: { ownerType: "User" },
      });
    // A resume or a renewal names that container by its id, and is decided the same.
    const own = field(
      (await pickBy(ACCOUNTS.person, "githost")).body,
      "id",
    ) as string;
    expect((await pickBy(ACCOUNTS.person, own)).body).toMatchObject({
      picked: true,
      id: own,
    });
    // Kept, but not for this agent: its first model call would be refused, so the start is, saying which secret.
    await answers({ kept: false, notChosen: "CLAUDE_CODE_OAUTH_TOKEN" });
    for (const runner of ["githost", null, own])
      expect((await pickBy(ACCOUNTS.person, runner)).body).toMatchObject({
        picked: false,
        because: "not-chosen",
        secret: "CLAUDE_CODE_OAUTH_TOKEN",
      });
    // With a computer, one not named goes there.
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    expect((await pickBy(ACCOUNTS.person, null)).body).toMatchObject({
      picked: true,
      id: a.id,
      container: null,
    });
    // An old key doesn't change that: the model call decides in the same order.
    const key = await stubOf("person").fetch("https://auth/claude-key", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
      body: JSON.stringify({ key: "sk-ant-stand-in-a-for-tests" }),
    });
    expect(key.status).toBe(200);
    expect((await pickBy(ACCOUNTS.person, "githost")).body).toMatchObject({
      because: "not-chosen",
    });
    await answers({ kept: false });
    expect((await pickBy(ACCOUNTS.person, "githost")).body).toMatchObject({
      picked: true,
    });
    // Not answering isn't "there's no key"; a computer named doesn't ask.
    await answers({ kept: true }, true);
    const away = await pickBy(ACCOUNTS.person, "githost");
    expect(away.status).toBe(503);
    expect(JSON.stringify(away.body)).toContain("couldn't check");
    expect((await pickBy(ACCOUNTS.person, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });
  });

  it("takes a start from an agent whose own session runs on the computer, for helpers beside it", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 0);
    await standing(b.id, 1000, 0);
    // The owner's lead, say, running on a and not on either list, starts a helper.
    const lead = 9_100_001;
    const place = (runnerId: string) =>
      inAccount("person", (context) => {
        RunnerSql.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId: lead,
          runnerId,
          since: Date.now(),
        });
      });
    await place(a.id);
    expect((await pickBy(lead, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });
    // None named goes beside it, though b has as much room; b itself isn't its to start on.
    expect((await pickBy(lead, null)).body).toMatchObject({ id: a.id });
    expect((await pickBy(lead, b.id)).body).toMatchObject({
      why: "not-allowed",
      name: "b",
    });
    // The same owner's agent anywhere else, its own container say, is refused as anyone is.
    await place("container-of-the-lead");
    expect((await pickBy(lead, a.id)).body).toMatchObject({
      picked: false,
      why: "not-allowed",
      name: "a",
      owner: "mona",
    });
    expect((await pickBy(lead, null)).body).toMatchObject({
      why: "not-allowed",
    });
  });

  it("starts an agent's helper in its own container once there's a key, and beside it only by name", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    const lead = 9_100_002;
    await inAccount("person", (context) => {
      RunnerSql.place(context.sql, {
        accountId: ACCOUNTS.person,
        agentId: lead,
        runnerId: a.id,
        since: Date.now(),
      });
      ClaudeSql.upsertKey(context.sql, {
        accountId: ACCOUNTS.person,
        box: "sealed-stand-in",
        kind: "key",
        addedBy: ACCOUNTS.person,
        addedAt: Date.now(),
      });
    });
    // a has room, and the lead runs on it; with no runner named the helper still gets a container.
    const unnamed = (await pickBy(lead, null)).body;
    expect(unnamed).toMatchObject({ picked: true });
    expect(field(unnamed, "id")).not.toBe(a.id);
    expect(field(unnamed, "container")).not.toBeNull();
    // Named, it goes beside the lead.
    expect((await pickBy(lead, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });
  });

  it("lets only the person change their computer's list, and not for whoever registered it", async () => {
    await world();
    const a = await register("person", "person", "a");
    for (const method of ["GET", "PUT", "DELETE"] as const)
      expect(
        (
          await allowed(
            "stranger",
            method,
            a.id,
            method === "GET" ? undefined : ACCOUNTS.stranger,
          )
        ).status,
        method,
      ).toBe(403);
    expect((await allowed("person", "PUT", a.id, ACCOUNTS.person)).status).toBe(
      422,
    );
    expect(
      (await allowed("person", "PUT", "nope", ACCOUNTS.agent)).status,
    ).toBe(404);
  });

  it("refuses a caller acting for another agent than the body's", async () => {
    await world();
    await register("person", "person");
    const answer = await pick(null, ACCOUNTS.stranger);
    expect(answer.status).toBe(403);
  });

  it("refuses a principal: only auth's session start picks", async () => {
    await world();
    const answer = await call(
      "person",
      await seal("person"),
      "POST",
      "/runners/pick",
      {
        agentId: ACCOUNTS.agent,
        runner: null,
      },
    );
    expect(answer.status).toBe(403);
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

/** The route's ceiling, from the table. */
function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A namespace that counts each object's fetch. */
function counting(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

/** The caller a bearer makes, as the edge reads it. */
async function callerOf(bearer: string): Promise<Caller> {
  if (bearer.startsWith("gh")) return { kind: "raw", credential: bearer };
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return { kind: "claims", opened };
}

/** Run an op at an Account as `bearer`, every call it makes to a Domain counted. */
async function counted(
  account: FixtureAccount,
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  const caller = await callerOf(bearer);
  await inAccount(account, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      RepoDomain: counting(context.env.RepoDomain, calls),
      RunnerQueueDomain: counting(context.env.RunnerQueueDomain, calls),
      KeysDomain: counting(context.env.KeysDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
    });
  });
  return calls;
}

describe("each route's calls, within its row", () => {
  const body: Runner.CreateBody = {
    name: "box",
    kind: "local",
    capacity: null,
  };

  it("at an organization: the Tenant's whichMembers, once per route", async () => {
    await world();
    const { id } = await register("org", "person");
    const person = await seal("person");
    const tenant = ["t" + String(ACCOUNTS.org)];
    const runs: readonly [string, (a: Account.ContextAccess) => unknown][] = [
      ["POST /runners", (a) => RunnerOps.registerRunner(a, body, Date.now())],
      ["GET /runners", (a) => RunnerOps.listRunners(a, Date.now())],
      ["GET /runners/:id", (a) => RunnerOps.getRunner(a, id)],
      [
        "PUT /runners/:id/capacity",
        (a) => RunnerOps.setRunnerCapacity(a, id, { capacity: 2 }),
      ],
      ["DELETE /runners/:id", (a) => RunnerOps.removeRunner(a, id, Date.now())],
    ];
    for (const [key, run] of runs) {
      const calls = await counted("org", person, run);
      expect(calls, key).toEqual(tenant);
      // A registration on a token is one more: its record at the person's Account (org-agents.test).
      expect(calls.length + (key === "POST /runners" ? 1 : 0), key).toBe(
        ceiling(key),
      );
    }
  });

  it("at a person: none", async () => {
    await world();
    const { id } = await register("person", "person");
    const person = await seal("person");
    const runs: readonly [string, (a: Account.ContextAccess) => unknown][] = [
      ["POST /runners", (a) => RunnerOps.registerRunner(a, body, Date.now())],
      ["GET /runners", (a) => RunnerOps.listRunners(a, Date.now())],
      ["GET /runners/:id", (a) => RunnerOps.getRunner(a, id)],
      [
        "PUT /runners/:id/capacity",
        (a) => RunnerOps.setRunnerCapacity(a, id, { capacity: 2 }),
      ],
      ["DELETE /runners/:id", (a) => RunnerOps.removeRunner(a, id, Date.now())],
    ];
    for (const [key, run] of runs) {
      const calls = await counted("person", person, run);
      expect(calls, key).toEqual([]);
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
    }
  });

  it("POST /runner/verify and /runner/leave: none; POST /runners/pick: the owner's keys object, once", async () => {
    await world();
    const { token } = await register("person", "person");
    const verified = await counted("person", token, (a) =>
      RunnerOps.verifyRunner(a, token, Date.now()),
    );
    expect(verified).toEqual([]);
    expect(verified.length).toBe(ceiling("POST /runner/verify"));
    const { token: leaving } = await register("person", "person", "leaving");
    const left = await counted("person", leaving, (a) =>
      RunnerOps.leaveRunner(a, leaving, Date.now()),
    );
    expect(left).toEqual([]);
    expect(left.length).toBe(ceiling("POST /runner/leave"));
    const picked = await counted(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      (a) =>
        RunnerOps.pickRunner(
          a,
          { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
          Date.now(),
        ),
    );
    expect(picked).toEqual(["a" + String(ACCOUNTS.person)]);
    expect(picked.length).toBe(ceiling("POST /runners/pick"));
  });
});
