// A container start's codespace secrets (codespace-secrets.ts): what the engine asks api, what it opens, what
// it leaves out, and that no value reaches a log.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys, x25519Ring } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import { agentStart } from "../src/agent-start.ts";
import * as CodespaceSecrets from "../src/codespace-secrets.ts";

const keys = makeKeys();
const ring = x25519Ring("k1");
const OPENS = JSON.stringify(ring.ring);
const PUBLIC = JSON.stringify(ring.public);
const OF: AgentGithost.Of = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const ORIGIN = "https://githost.example";

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly owner: string | null;
}

function githostWith(answer: () => Response | Promise<Response>): {
  githost: AgentGithost.Githost;
  asked: Asked[];
} {
  const asked: Asked[] = [];
  const engine = keys.service.engine;
  assert.ok(engine !== undefined);
  return {
    asked,
    githost: {
      origin: ORIGIN,
      serviceKeys: engine,
      claudeKeys: "",
      claudeApi: "",
      claudeToken: { account: "", token: undefined },
      keys: { open: undefined, seal: "" },
      send: async (request) => {
        const url = new URL(request.url);
        asked.push({
          method: request.method,
          path: url.pathname,
          owner: request.headers.get("x-githost-owner"),
        });
        return await answer();
      },
    },
  };
}

const sealed = (scope: string, name: string, value: string): Promise<string> =>
  sealBox(PUBLIC, CodespaceSecrets.boxContext(scope, name), value);

async function entry(
  name: string,
  scope: string,
  value: string,
  level = "repository",
): Promise<Record<string, unknown>> {
  return {
    name,
    level,
    scope,
    box: await sealed(scope, name, value),
    standIn: null,
  };
}

const answered = (secrets: unknown[], remoteControl = false): Response =>
  Response.json({ secrets, more: false, remoteControl });

/** Every line logged while `run` runs, as text. */
let logged: string[] = [];
const originals = { log: console.log, error: console.error };
beforeEach(() => {
  logged = [];
  const keep = (...parts: unknown[]): void => {
    logged.push(parts.map((p) => String(p)).join(" "));
  };
  console.log = keep;
  console.error = keep;
});
afterEach(() => {
  console.log = originals.log;
  console.error = originals.error;
});

void describe("CodespaceSecrets.forStart", () => {
  void it("asks nothing and adds nothing without KEYS_PRIVATE_KEYS", async () => {
    const { githost, asked } = githostWith(() => answered([]));
    for (const opens of [undefined, "", "  "]) {
      const got = await CodespaceSecrets.forStart(githost, OF, opens);
      assert.deepEqual(got.env, {});
    }
    assert.equal(asked.length, 0);
  });

  void it("asks api once, as the container, and puts each opened value in env, named in GITHOST_SECRET_ENV", async () => {
    const secrets = [
      await entry("API_TOKEN", "r12", "made-up-repo-value"),
      await entry("ORG_THING", "a200", "made-up-org-value", "organization"),
    ];
    const { githost, asked } = githostWith(() => answered(secrets));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS);
    assert.deepEqual(asked, [
      { method: "POST", path: "/api/runner/secrets", owner: "101" },
    ]);
    assert.deepEqual(got.env, {
      API_TOKEN: "made-up-repo-value",
      ORG_THING: "made-up-org-value",
      GITHOST_SECRET_ENV: "API_TOKEN ORG_THING",
    });
    assert.deepEqual(got.secretNames, ["API_TOKEN", "ORG_THING"]);
    assert.equal(got.userOf, null);
  });

  void it("says whose user secrets it holds, only once one of theirs opens", async () => {
    const mine = await entry("MINE", "a101", "made-up-user-value", "user");
    const { githost } = githostWith(() => answered([mine]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS);
    assert.equal(got.userOf, 101);
    const moved = { ...mine, scope: "a102" };
    const none = await CodespaceSecrets.forStart(
      githostWith(() => answered([moved])).githost,
      OF,
      OPENS,
    );
    assert.equal(none.userOf, null);
  });

  void it("opens a box only for the scope and name it was sealed for", async () => {
    const moved = {
      ...(await entry("API_TOKEN", "r12", "made-up-value")),
      scope: "r13",
    };
    const renamed = {
      ...(await entry("API_TOKEN", "r12", "made-up-value")),
      name: "OTHER",
    };
    const { githost } = githostWith(() => answered([moved, renamed]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS);
    assert.deepEqual(got.env, {});
  });

  void it("gives a held-back secret as a stand-in toward its hosts, never its value, and leaves out one it can't make", async () => {
    const SHAPE = { prefix: "npm_", length: 40, alphabet: "base62" };
    const held = {
      name: "NPM_TOKEN",
      level: "user",
      scope: "a101",
      box: null,
      standIn: {
        secret: "a101:NPM_TOKEN",
        where: {
          hosts: ["registry.npmjs.org"],
          headers: [{ header: "authorization", how: "bearer" }],
          calls: null,
        },
        shape: SHAPE,
      },
    };
    // Even a box beside a stand-in is never opened into env.
    const boxed = {
      ...held,
      name: "BOXED",
      box: await sealed("a101", "BOXED", "made-up-boxed-value"),
      standIn: { ...held.standIn, secret: "a101:BOXED" },
    };
    // No shape it can make a stand-in of: neither value nor stand-in.
    const shapeless = {
      ...held,
      name: "SHAPELESS",
      standIn: { secret: "a101:SHAPELESS", where: held.standIn.where },
    };
    const { githost } = githostWith(() => answered([held, boxed, shapeless]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS);
    assert.deepEqual(got.env, {});
    assert.deepEqual(
      got.held.map((h) => [h.key, h.name, h.hosts]),
      [
        ["a101:NPM_TOKEN", "NPM_TOKEN", ["registry.npmjs.org"]],
        ["a101:BOXED", "BOXED", ["registry.npmjs.org"]],
      ],
    );
    // It holds a way to use a person's secret: it opens for that person alone.
    assert.equal(got.userOf, 101);
    assert.ok(!logged.join("\n").includes("made-up-boxed-value"));
  });

  void it("leaves ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN out under Remote Control, and only then", async () => {
    const secrets = [
      await entry("ANTHROPIC_API_KEY", "a101", "sk-ant-made-up", "user"),
      await entry("ANTHROPIC_AUTH_TOKEN", "a101", "made-up-bearer", "user"),
      await entry(
        "CLAUDE_CODE_OAUTH_TOKEN",
        "a101",
        "sk-ant-oat01-made-up",
        "user",
      ),
    ];
    const on = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets, true)).githost,
      OF,
      OPENS,
    );
    assert.deepEqual(Object.keys(on.env).sort(), [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GITHOST_SECRET_ENV",
    ]);
    const off = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets, false)).githost,
      OF,
      OPENS,
    );
    assert.equal(off.secretNames.length, 3);
  });

  void it("leaves out a name programs read for something else, the three standard Claude names aside", async () => {
    const secrets = [
      await entry("LD_PRELOAD", "r12", "/tmp/made-up.so"),
      await entry("GITHOST_URL", "r12", "https://made-up.example"),
      await entry("ANTHROPIC_BASE_URL", "r12", "https://made-up.example"),
      await entry("CLAUDE_CONFIG_DIR", "r12", "/tmp/made-up"),
      await entry("CLAUDE_ENV_FILE", "r12", "/tmp/made-up"),
      await entry("GITHOSTD_TOKEN", "r12", "made-up"),
      await entry("GITHOST_PASS_ENV", "r12", "LD_PRELOAD"),
      await entry("GITHOST_SECRET_ENV", "r12", "PATH"),
      await entry("NODE_EXTRA_CA_CERTS", "r12", "/tmp/made-up.pem"),
      await entry("REQUESTS_CA_BUNDLE", "r12", "/tmp/made-up.pem"),
      await entry("BAD-NAME", "r12", "made-up"),
      await entry("1ST", "r12", "made-up"),
      await entry("WITH SPACE", "r12", "made-up"),
    ];
    const { githost } = githostWith(() => answered(secrets));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS);
    assert.deepEqual(got.env, {});
    const all = logged.join("\n");
    for (const name of [
      "CLAUDE_ENV_FILE",
      "GITHOSTD_TOKEN",
      "NODE_EXTRA_CA_CERTS",
      "BAD-NAME",
    ])
      assert.ok(all.includes(name), name);
    assert.doesNotMatch(all, /made-up/);
  });

  void it("starts without secrets when api doesn't answer, and logs no value", async () => {
    const secrets = [await entry("API_TOKEN", "r12", "made-up-secret-value")];
    for (const answer of [
      () => new Response("no", { status: 502 }),
      () => Response.json({ nothing: true }),
    ]) {
      const got = await CodespaceSecrets.forStart(
        githostWith(answer).githost,
        OF,
        OPENS,
      );
      assert.deepEqual(got.env, {});
    }
    // And a start that leaves secrets out names them, never their values.
    const { githost } = githostWith(() =>
      answered([{ ...secrets[0], scope: "r99" }], true),
    );
    await CodespaceSecrets.forStart(githost, OF, OPENS);
    const all = logged.join("\n");
    assert.match(all, /API_TOKEN/);
    assert.doesNotMatch(all, /made-up-secret-value/);
  });
});

void describe("a start with codespace secrets", () => {
  void it("names them in GITHOST_SECRET_ENV, never in GITHOST_PASS_ENV, and a saved key's stand-in keeps its name", async () => {
    const secrets = [
      await entry("API_TOKEN", "r12", "made-up-repo-value"),
      await entry("NPM_TOKEN", "r12", "made-up-real-npm"),
    ];
    const got = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets)).githost,
      OF,
      OPENS,
    );
    const standIns = { NPM_TOKEN: "npm_stand-in" };
    const start = agentStart(
      undefined,
      ORIGIN,
      "key",
      standIns,
      undefined,
      CodespaceSecrets.besides(got, standIns),
    );
    const env = start.env ?? {};
    assert.equal(env["API_TOKEN"], "made-up-repo-value");
    assert.equal(env["NPM_TOKEN"], "npm_stand-in");
    assert.equal(env["GITHOST_SECRET_ENV"], "API_TOKEN");
    assert.equal(env["GITHOST_PASS_ENV"], "NPM_TOKEN");
  });

  void it("adds nothing when there are none", () => {
    const start = agentStart(undefined, ORIGIN, "key", {}, undefined, {});
    const env = start.env ?? {};
    assert.equal(env["GITHOST_SECRET_ENV"], undefined);
    assert.equal(env["GITHOST_PASS_ENV"], undefined);
  });
});
