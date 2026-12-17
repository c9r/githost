// The owner's claude.ai sign-in at login.internal (agent-login.ts): kept by githost as a person set it, sealed before
// it goes to githost and opened only here; who may hold it is githost's to say. githost is a fake that answers as
// auth's /claude-login routes do.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openBox, sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import { login, LOGIN_HOST } from "../src/agent-login.ts";

const KEYS = makeKeys();
const CLAUDE_KEYS = KEYS.shared["CLAUDE_KEYS"] ?? "";
const CLAUDE_PUBLIC_KEYS = KEYS.shared["CLAUDE_PUBLIC_KEYS"] ?? "";
const SERVICE_KEYS = KEYS.service.engine ?? "";

/** Made up, never a real sign-in. */
const PAIR = {
  accessToken: "sk-ant-oat01-stand-in-access",
  refreshToken: "sk-ant-ort01-stand-in-refresh",
  expiresAt: 1_800_000_000_000,
  scopes: ["user:inference"],
};
/** A newer sign-in a person set since, made up too. */
const NEW_PAIR = {
  accessToken: "sk-ant-oat01-stand-in-new-access",
  refreshToken: "sk-ant-ort01-stand-in-new-refresh",
  expiresAt: 1_900_000_000_000,
};
const OF: AgentGithost.Of = { runnerId: "rr1", ownerId: 7, agentId: 9 };
const BOOT = "11111111-1111-4111-8111-111111111111";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** A githost that answers `reply` to every call, and keeps what it was sent. */
function githostOf(
  reply: (sent: Sent) => unknown,
  login: Partial<AgentGithost.Githost["login"]> = {},
): { githost: AgentGithost.Githost; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    githost: {
      origin: "https://githost.test",
      serviceKeys: SERVICE_KEYS,
      claudeKeys: CLAUDE_KEYS,
      claudeApi: "https://claude.test",
      login: { publicKeys: CLAUDE_PUBLIC_KEYS, ...login },
      send: async (request) => {
        const text = await request.text();
        const call: Sent = {
          method: request.method,
          path: new URL(request.url).pathname,
          body: text === "" ? null : JSON.parse(text),
        };
        sent.push(call);
        const body = reply(call);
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

/** A pair sealed as auth keeps it, for owner 7. */
const sealed = (pair: unknown): Promise<string> =>
  sealBox(CLAUDE_PUBLIC_KEYS, "claude-login a7", JSON.stringify(pair));

void describe("the owner's sign-in at login.internal", () => {
  void it("gives the pair githost keeps to the container start it gives it to, opening it here", async () => {
    const box = await sealed(PAIR);
    const { githost, sent } = githostOf(() => ({
      kind: "given",
      box,
      generation: 3,
      until: 1,
    }));
    const response = await call(githost, "GET", "/claude-login");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      claudeAiOauth: PAIR,
      generation: 3,
    });
    // One call, to the owner's routes, with this start's id and nothing else.
    assert.deepEqual(sent, [
      {
        method: "POST",
        path: "/api/runner/claude-login",
        body: { boot: BOOT },
      },
    ]);
  });

  void it("refuses a box that doesn't open to a pair", async () => {
    for (const box of [
      await sealBox(
        CLAUDE_PUBLIC_KEYS,
        "claude-login a8",
        JSON.stringify(PAIR),
      ),
      await sealed({ accessToken: "x" }),
    ]) {
      const { githost } = githostOf(() => ({
        kind: "given",
        box,
        generation: 3,
        until: 1,
      }));
      const failed = await call(githost, "GET", "/claude-login").catch(
        (e: unknown) => e,
      );
      assert.equal(field(failed, "status"), 502);
    }
  });

  void it("says only until when to another agent's container, and nothing to one that may not have it", async () => {
    const held = githostOf(() => ({ kind: "held", until: 123 }));
    const busy = await call(held.githost, "GET", "/claude-login");
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { until: 123 });
    const refused = githostOf(() => ({ kind: "refused" }));
    const none = await call(refused.githost, "GET", "/claude-login");
    assert.equal(none.status, 404);
    assert.ok(!(await none.text()).includes(PAIR.accessToken));
  });

  void it("answers nothing, asking nobody, without CLAUDE_PUBLIC_KEYS", async () => {
    for (const publicKeys of ["", "not keys"]) {
      const { githost, sent } = githostOf(
        () => {
          throw new Error("asked");
        },
        { publicKeys },
      );
      for (const [method, path, body] of [
        ["GET", "/claude-login", undefined],
        ["PUT", "/claude-login", { claudeAiOauth: PAIR, generation: 3 }],
        ["POST", "/claude-login/lease", { generation: 3 }],
        ["DELETE", "/claude-login/lease", undefined],
      ] as const)
        assert.equal(
          (await call(githost, method, path, body)).status,
          404,
          method + " " + path,
        );
      assert.equal(sent.length, 0);
    }
  });

  void it("puts a refreshed pair back sealed, from the holder of its generation", async () => {
    const fresh = {
      ...PAIR,
      accessToken: "sk-ant-oat01-stand-in-fresh",
      expiresAt: PAIR.expiresAt + 1,
    };
    const { githost, sent } = githostOf((s) =>
      field(s.body, "generation") === 3
        ? { kind: "held", until: 2, kept: true }
        : field(s.body, "generation") === 4
          ? { kind: "held", until: 2, kept: false }
          : { kind: "lost" },
    );
    const kept = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: fresh,
      generation: 3,
    });
    assert.equal(kept.status, 204);
    const put = sent[0];
    assert.ok(put !== undefined);
    assert.equal(put.method, "PUT");
    assert.equal(field(put.body, "boot"), BOOT);
    assert.equal(field(put.body, "expiresAt"), fresh.expiresAt);
    assert.equal(field(put.body, "generation"), 3);
    assert.ok(typeof put.body === "object" && put.body !== null);
    assert.deepEqual(Object.keys(put.body).sort(), [
      "boot",
      "box",
      "expiresAt",
      "generation",
    ]);
    assert.ok(!JSON.stringify(put.body).includes(fresh.accessToken));
    assert.deepEqual(
      JSON.parse(
        (await openBox(
          CLAUDE_KEYS,
          "claude-login a7",
          String(field(put.body, "box")),
        )) ?? "",
      ),
      fresh,
    );
    // Not newer than the one kept: 200, kept false.
    const older = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: fresh,
      generation: 4,
    });
    assert.equal(older.status, 200);
    assert.deepEqual(await older.json(), { kept: false });
    const lost = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: fresh,
      generation: 2,
    });
    assert.equal(lost.status, 409);
    // Not a pair: refused here, githost not asked.
    const before = sent.length;
    const bad = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: { accessToken: "x" },
      generation: 3,
    }).catch((e: unknown) => e);
    assert.equal(field(bad, "status"), 400);
    assert.equal(sent.length, before);
  });

  void it("renews and lets go of the lease, and tells a holder that may no longer hold it", async () => {
    const answers: unknown[] = [
      { kind: "held", until: 5, kept: false },
      { kind: "refused" },
      null,
    ];
    const { githost, sent } = githostOf(() => answers.shift());
    assert.equal(
      (await call(githost, "POST", "/claude-login/lease", { generation: 3 }))
        .status,
      204,
    );
    assert.equal(
      (await call(githost, "POST", "/claude-login/lease", { generation: 3 }))
        .status,
      404,
    );
    assert.equal(
      (await call(githost, "DELETE", "/claude-login/lease")).status,
      204,
    );
    // Every lease call says which container start it's from.
    assert.deepEqual(
      sent.map((s) => field(s.body, "boot")),
      [BOOT, BOOT, BOOT],
    );
    assert.deepEqual(
      sent.map((s) => s.method + " " + s.path),
      [
        "POST /api/runner/claude-login/lease",
        "POST /api/runner/claude-login/lease",
        "DELETE /api/runner/claude-login/lease",
      ],
    );
  });

  void it("hands a sign-in a person set since in place of the holder's, on a PUT and on a renewal", async () => {
    const box = await sealed(NEW_PAIR);
    const { githost, sent } = githostOf(() => ({
      kind: "reseeded",
      box,
      generation: 5,
      until: 9,
    }));
    const put = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: PAIR,
      generation: 3,
    });
    assert.equal(put.status, 200);
    assert.equal(put.headers.get("cache-control"), "no-store");
    assert.deepEqual(await put.json(), {
      claudeAiOauth: NEW_PAIR,
      generation: 5,
    });
    const renewed = await call(githost, "POST", "/claude-login/lease", {
      generation: 3,
    });
    assert.equal(renewed.status, 200);
    assert.deepEqual(await renewed.json(), {
      claudeAiOauth: NEW_PAIR,
      generation: 5,
    });
    assert.deepEqual(
      sent.map((s) => s.method + " " + s.path),
      ["PUT /api/runner/claude-login", "POST /api/runner/claude-login/lease"],
    );
    assert.deepEqual(sent[1]?.body, { boot: BOOT, generation: 3 });
  });

  void it("tells the holder when no sign-in is kept any more, on a PUT and on a renewal", async () => {
    const { githost } = githostOf(() => ({ kind: "gone" }));
    const put = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: PAIR,
      generation: 3,
    });
    assert.equal(put.status, 410);
    assert.deepEqual(await put.json(), { gone: true });
    const renewed = await call(githost, "POST", "/claude-login/lease", {
      generation: 3,
    });
    assert.equal(renewed.status, 410);
    assert.deepEqual(await renewed.json(), { gone: true });
  });

  void it("tells a renewal its lease is lost", async () => {
    const { githost } = githostOf(() => ({ kind: "lost" }));
    const lost = await call(githost, "POST", "/claude-login/lease", {
      generation: 3,
    });
    assert.equal(lost.status, 409);
    assert.deepEqual(await lost.json(), { lost: true });
  });
});
