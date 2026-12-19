// A person's claude.ai login at login.internal (agent-login.ts): their REMOTE_CONTROL_CREDENTIALS_JSON codespace
// secret, opened only here (KEYS_PRIVATE_KEYS) and sealed back only here (KEYS_PUBLIC_KEYS), bound to that person's
// secret; the wire githostd speaks (runner-box's #116) unchanged; and the one-time carry of the old store's login,
// opened with CLAUDE_KEYS and re-sealed to the keys ring in the same call. githost is a fake that answers as api's
// /api/runner/claude-login routes do.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openBox, sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import { login, LOGIN_HOST } from "../src/agent-login.ts";

const KEYS = makeKeys();
const CLAUDE_KEYS = KEYS.shared["CLAUDE_KEYS"] ?? "";
const CLAUDE_PUBLIC_KEYS = KEYS.shared["CLAUDE_PUBLIC_KEYS"] ?? "";
const KEYS_PRIVATE_KEYS = KEYS.shared["KEYS_PRIVATE_KEYS"] ?? "";
const KEYS_PUBLIC_KEYS = KEYS.shared["KEYS_PUBLIC_KEYS"] ?? "";
const SERVICE_KEYS = KEYS.service.engine ?? "";

/** Made up, never a real login. */
const PAIR = {
  accessToken: "sk-ant-oat01-stand-in-access",
  refreshToken: "sk-ant-ort01-stand-in-refresh",
  expiresAt: 1_800_000_000_000,
  scopes: ["user:inference"],
};
const FRESH = {
  ...PAIR,
  refreshToken: "sk-ant-ort01-stand-in-fresh",
  expiresAt: 1_900_000_000_000,
};
const OF: AgentGithost.Of = { runnerId: "rr1", ownerId: 7, agentId: 9 };
/** The person the agent answers to, whose secret the login is. */
const PERSON = 5;
const CONTEXT = "codespace-secret a5 REMOTE_CONTROL_CREDENTIALS_JSON";
const BOOT = "11111111-1111-4111-8111-111111111111";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** A githost that answers `reply` to every call, and keeps what it was sent. */
function githostOf(reply: (sent: Sent, n: number) => unknown): {
  githost: AgentGithost.Githost;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  return {
    sent,
    githost: {
      origin: "https://githost.test",
      serviceKeys: SERVICE_KEYS,
      claudeKeys: CLAUDE_KEYS,
      claudeApi: "https://claude.test",
      claudeToken: { account: "", token: undefined },
      keys: { open: KEYS_PRIVATE_KEYS, seal: KEYS_PUBLIC_KEYS },
      send: async (request) => {
        const text = await request.text();
        const call: Sent = {
          method: request.method,
          path: new URL(request.url).pathname,
          body: text === "" ? null : JSON.parse(text),
        };
        sent.push(call);
        const body = await reply(call, sent.length);
        return body === null
          ? new Response(null, { status: 204 })
          : Response.json(body);
      },
    },
  };
}

const call = (
  githost: AgentGithost.Githost,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> =>
  login(
    new Request("http://" + LOGIN_HOST + path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    new URL("http://" + LOGIN_HOST + path),
    { of: OF, boot: BOOT, githost },
  );

const field = (v: unknown, name: string): unknown =>
  Reflect.get(Object(v), name);

/** The secret as the person set it: `.credentials.json`'s text, sealed to their secret. */
const secretBox = (text = JSON.stringify({ claudeAiOauth: PAIR })) =>
  sealBox(KEYS_PUBLIC_KEYS, CONTEXT, text);

void describe("a person's login at login.internal", () => {
  void it("gives the pair from the person's secret to the start githost gives it to, opening it here", async () => {
    const box = await secretBox();
    const { githost, sent } = githostOf(() => ({
      kind: "given",
      box,
      generation: 3,
      until: 1,
      personId: PERSON,
    }));
    const response = await call(githost, "GET", "/claude-login");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      claudeAiOauth: PAIR,
      generation: 3,
    });
    const [ask, ...more] = sent;
    assert.ok(ask !== undefined && more.length === 0);
    assert.equal(ask.path, "/api/runner/claude-login");
    assert.deepEqual(ask.body, { boot: BOOT });
  });

  void it("takes a bare claudeAiOauth too, and refuses a box bound to another person's secret", async () => {
    const bare = await secretBox(JSON.stringify(PAIR));
    const one = githostOf(() => ({
      kind: "given",
      box: bare,
      generation: 1,
      until: 1,
      personId: PERSON,
    }));
    assert.equal((await call(one.githost, "GET", "/claude-login")).status, 200);
    const elsewhere = githostOf(() => ({
      kind: "given",
      box: bare,
      generation: 1,
      until: 1,
      personId: PERSON + 1,
    }));
    await assert.rejects(
      call(elsewhere.githost, "GET", "/claude-login"),
      (error: unknown) =>
        Reflect.get(Object(error), "status") === 502 &&
        !String(Reflect.get(Object(error), "message")).includes(
          PAIR.accessToken,
        ),
    );
  });

  void it("says only until when while held, and nothing to one that may not have it", async () => {
    const held = githostOf(() => ({ kind: "held", until: 123 }));
    const busy = await call(held.githost, "GET", "/claude-login");
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { until: 123 });
    const refused = githostOf(() => ({ kind: "refused" }));
    assert.equal(
      (await call(refused.githost, "GET", "/claude-login")).status,
      404,
    );
  });

  void it("answers a renewal as githostd reads it: 204, reseeded with the new pair, 409 lost, 410 gone, 404 refused", async () => {
    const renew = async (answer: unknown) =>
      await call(
        githostOf(() => answer).githost,
        "POST",
        "/claude-login/lease",
        { generation: 2 },
      );
    assert.equal(
      (await renew({ kind: "held", until: 1, kept: false, personId: PERSON }))
        .status,
      204,
    );
    const reseeded = await renew({
      kind: "reseeded",
      box: await secretBox(JSON.stringify({ claudeAiOauth: FRESH })),
      generation: 3,
      until: 1,
      personId: PERSON,
    });
    assert.equal(reseeded.status, 200);
    assert.deepEqual(await reseeded.json(), {
      claudeAiOauth: FRESH,
      generation: 3,
    });
    assert.equal((await renew({ kind: "lost" })).status, 409);
    assert.equal((await renew({ kind: "gone" })).status, 410);
    assert.equal((await renew({ kind: "refused" })).status, 404);
  });

  void it("writes a refreshed pair back sealed to the person's secret, after a renewal says whose it is", async () => {
    const { githost, sent } = githostOf((s) =>
      s.method === "POST"
        ? { kind: "held", until: 1, kept: false, personId: PERSON }
        : { kind: "held", until: 1, kept: true, personId: PERSON },
    );
    const response = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: FRESH,
      generation: 2,
    });
    assert.equal(response.status, 204);
    const [renewal, put, ...more] = sent;
    assert.ok(renewal !== undefined && put !== undefined && more.length === 0);
    assert.equal(renewal.path, "/api/runner/claude-login/lease");
    assert.equal(put.method, "PUT");
    assert.equal(field(put.body, "generation"), 2);
    assert.equal(field(put.body, "expiresAt"), FRESH.expiresAt);
    assert.ok(!JSON.stringify(put.body).includes(FRESH.refreshToken));
    const kept = await openBox(
      KEYS_PRIVATE_KEYS,
      CONTEXT,
      String(field(put.body, "box")),
    );
    assert.deepEqual(JSON.parse(kept ?? ""), { claudeAiOauth: FRESH });
  });

  void it("never writes back an old chain once its person set the login anew: the new pair instead", async () => {
    const { githost, sent } = githostOf(async () => ({
      kind: "reseeded",
      box: await secretBox(JSON.stringify({ claudeAiOauth: FRESH })),
      generation: 3,
      until: 1,
      personId: PERSON,
    }));
    const response = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: PAIR,
      generation: 2,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      claudeAiOauth: FRESH,
      generation: 3,
    });
    assert.equal(sent.length, 1);
  });

  void it("carries the old store's login into the person's secret once, re-sealed here, then asks again", async () => {
    const old = await sealBox(
      CLAUDE_PUBLIC_KEYS,
      "claude-login a7",
      JSON.stringify(PAIR),
    );
    let carried = false;
    const { githost, sent } = githostOf((s) => {
      if (s.path === "/api/runner/claude-login/carry")
        if (s.method === "POST")
          return { kind: "carry", personId: PERSON, box: old, expiresAt: 1 };
        else {
          carried = true;
          return { kind: "carried", carried: true };
        }
      return carried
        ? { kind: "held", until: 1, kept: false, personId: PERSON }
        : { kind: "carry" };
    });
    const response = await call(githost, "POST", "/claude-login/lease", {
      generation: 7,
    });
    assert.equal(response.status, 204);
    assert.deepEqual(
      sent.map((s) => s.method + " " + s.path),
      [
        "POST /api/runner/claude-login/lease",
        "POST /api/runner/claude-login/carry",
        "PUT /api/runner/claude-login/carry",
        "POST /api/runner/claude-login/lease",
      ],
    );
    const moved = sent.at(2)?.body;
    assert.equal(field(moved, "boot"), BOOT);
    assert.ok(!JSON.stringify(moved).includes(PAIR.refreshToken));
    assert.deepEqual(
      JSON.parse(
        (await openBox(
          KEYS_PRIVATE_KEYS,
          CONTEXT,
          String(field(moved, "box")),
        )) ?? "",
      ),
      { claudeAiOauth: PAIR },
    );
  });

  void it("answers 404 when githost won't carry, and never loops", async () => {
    const { githost, sent } = githostOf((s) =>
      s.path === "/api/runner/claude-login/carry"
        ? { kind: "refused" }
        : { kind: "carry" },
    );
    const response = await call(githost, "GET", "/claude-login");
    assert.equal(response.status, 404);
    assert.equal(sent.length, 2);
  });

  void it("lets the lease go in one call", async () => {
    const { githost, sent } = githostOf(() => null);
    const response = await call(githost, "DELETE", "/claude-login/lease");
    assert.equal(response.status, 204);
    assert.deepEqual(sent, [
      {
        method: "DELETE",
        path: "/api/runner/claude-login/lease",
        body: { boot: BOOT },
      },
    ]);
  });
});
