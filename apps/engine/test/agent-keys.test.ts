// An agent's saved keys as its container starts and as a request uses one (agent-keys.ts): what the engine
// asks api, what it makes of the answers, and that a container with no key starts as it always did.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import * as KeyPlace from "@githost/lib/key-place";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys, x25519Ring } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import * as AgentKeys from "../src/agent-keys.ts";
import { agentStart } from "../src/agent-start.ts";
import { jobStart } from "../src/runner-start.ts";
import * as KeyEgress from "../src/key-egress.ts";
import * as StandIn from "../src/stand-in.ts";

const keys = makeKeys();
const ring = x25519Ring("k1");
const OPENS = JSON.stringify(ring.ring);
const OF: AgentGithost.Of = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const AGENT: AgentKeys.KeyCaller = { kind: "agent", of: OF };
const JOB: AgentKeys.KeyCaller = { kind: "job", repoId: 12, jobId: 34 };
const ORIGIN = "https://githost.example";
const SHAPE: StandIn.Shape = { prefix: "npm_", length: 40, alphabet: "base62" };
const NPM: AgentKeys.HeldKey = {
  key: "r12.k1",
  name: "NPM_TOKEN",
  shape: SHAPE,
  hosts: ["registry.npmjs.org"],
};
const NONE = new Set<string>();
const REAL = "npm_made-up-real-value-0123456789abcdefgh";
const PLACE: KeyPlace.Place = {
  hosts: ["registry.npmjs.org"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: [{ name: "read", method: "GET", path: "/**" }],
};

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly claim: string;
  readonly body: unknown;
}

/** githost as the engine reaches it: `answer` for every call, and what was asked. */
function githostWith(answer: (asked: Asked) => Response | Promise<Response>): {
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
      login: { text: undefined, account: "", publicKeys: "" },
      send: async (request) => {
        const url = new URL(request.url);
        const one: Asked = {
          method: request.method,
          path: url.pathname + url.search,
          claim: (request.headers.get("authorization") ?? "").slice(7),
          body: request.method === "POST" ? await request.json() : undefined,
        };
        asked.push(one);
        return await answer(one);
      },
    },
  };
}

const listing = (items: readonly unknown[]): Response =>
  Response.json({ keys: items, more: false });

void describe("agentKeys, as a container starts", () => {
  void it("asks nothing and adds nothing without KEYS_PRIVATE_KEYS", async () => {
    const { githost, asked } = githostWith(() => listing([NPM]));
    for (const opens of [undefined, "", "  "]) {
      const got = await AgentKeys.agentKeys(githost, OF, opens, NONE);
      assert.deepEqual(got.env, {});
      assert.equal(got.hosts.size, 0);
    }
    assert.equal(asked.length, 0);
  });

  void it("adds nothing for an agent that holds no key, or when the list can't be had", async () => {
    for (const answer of [
      () => listing([]),
      () => new Response("not found", { status: 404 }),
      () => new Response("{}", { status: 200 }),
      () => Promise.reject(new Error("no answer")),
    ]) {
      const { githost, asked } = githostWith(answer);
      const got = await AgentKeys.agentKeys(githost, OF, OPENS, NONE);
      assert.deepEqual(got.env, {});
      assert.equal(got.hosts.size, 0);
      assert.equal(asked.length, 1, "one call a start");
    }
  });

  void it("asks once, as the engine for the agent, and gets a stand-in and the trust variables", async () => {
    const { githost, asked } = githostWith(() => listing([NPM]));
    const got = await AgentKeys.agentKeys(githost, OF, OPENS, NONE);
    assert.equal(asked.length, 1);
    const [call] = asked;
    assert.ok(call !== undefined);
    assert.equal(call.method, "GET");
    assert.equal(call.path, "/api/runner/keys");
    const verify = await importIssuerKeys(
      keys.principalPublic,
      keys.servicePublic,
    );
    for (const self of ["api", "repo"] as const) {
      const opened = await getAuthClaims(
        new Request(ORIGIN, {
          headers: { authorization: "Bearer " + call.claim },
        }),
        { keys: verify, self },
      );
      const { acting } = requireService(opened, {
        iss: ["engine"],
        purpose: "key",
      });
      assert.deepEqual(acting, { kind: "for", id: 7 });
    }

    const standIn = got.env["NPM_TOKEN"];
    assert.ok(standIn !== undefined);
    assert.match(standIn, /^npm_githostStandIn[A-Za-z0-9]{22}$/);
    assert.deepEqual(got.hosts.get("registry.npmjs.org"), [
      { key: "r12.k1", standIn },
    ]);
    for (const [name, value] of Object.entries(AgentKeys.TRUST_ENV))
      assert.equal(got.env[name], value);
  });
});

void describe("keysFor", () => {
  void it("makes the same stand-in each start, another for another agent, none from the key itself", async () => {
    const a = await AgentKeys.keysFor(OPENS, AGENT, [NPM], NONE);
    const again = await AgentKeys.keysFor(OPENS, AGENT, [NPM], NONE);
    const other = await AgentKeys.keysFor(
      OPENS,
      { kind: "agent", of: { ...OF, agentId: 8 } },
      [NPM],
      NONE,
    );
    assert.equal(a.env["NPM_TOKEN"], again.env["NPM_TOKEN"]);
    assert.notEqual(a.env["NPM_TOKEN"], other.env["NPM_TOKEN"]);
    // The stand-ins' secret is derived for them, not the private key's own bytes (keys-store's ask).
    const [first] = ring.ring;
    const raw = await StandIn.standInKey(first?.privateJwk.d ?? "");
    assert.notEqual(
      a.env["NPM_TOKEN"],
      await StandIn.standInOf(raw, "agent/7", NPM.key, SHAPE),
    );
  });

  void it("leaves out a key whose name the container needs, a name given twice, and hosts answered elsewhere", async () => {
    const got = await AgentKeys.keysFor(
      OPENS,
      AGENT,
      [
        { ...NPM, name: "PATH" },
        { ...NPM, name: "GITHOST_URL" },
        { ...NPM, name: "node_options" },
        { ...NPM, name: "LD_AUDIT" },
        { ...NPM, name: "https_proxy" },
        { ...NPM, name: "NOT A NAME" },
        { ...NPM, key: "r12.k2", name: "CLAUDE_CODE_OAUTH_TOKEN" },
        { ...NPM, key: "r12.k3", hosts: ["githost.example"] },
        {
          ...NPM,
          key: "r12.k4",
          hosts: ["localhost", "10.0.0.1", "a.example:8443", "*.example.com"],
        },
        NPM,
        { ...NPM, key: "r12.k5" },
      ],
      new Set(["githost.example"]),
    );
    assert.deepEqual(
      Object.keys(got.env).filter((n) => !(n in AgentKeys.TRUST_ENV)),
      ["NPM_TOKEN"],
    );
    assert.deepEqual([...got.hosts.keys()], ["registry.npmjs.org"]);
    assert.equal(got.hosts.get("registry.npmjs.org")?.[0]?.key, "r12.k1");
  });

  void it("takes ordinary names, and refuses what makes programs load, or send, elsewhere", () => {
    for (const name of ["NPM_TOKEN", "GH_TOKEN", "my_token", "_X"])
      assert.ok(AgentKeys.isKeyName(name), name);
    for (const name of [
      "PATH",
      "path",
      "LD_AUDIT",
      "ld_preload",
      "DYLD_INSERT_LIBRARIES",
      "HTTP_PROXY",
      "https_proxy",
      "NO_PROXY",
      "PYTHONSTARTUP",
      "PYTHONPATH",
      "PERL5OPT",
      "PERL5LIB",
      "RUBYOPT",
      "NODE_PATH",
      "NODE_OPTIONS",
      "PROMPT_COMMAND",
      "BASH_FUNC_x",
      "BASH_ENV",
      "GITHOSTD_TOKEN",
      "GIT_SSH_COMMAND",
      "JAVA_TOOL_OPTIONS",
      "",
      "1TOKEN",
      "A=B",
      "X".repeat(129),
    ])
      assert.equal(AgentKeys.isKeyName(name), false, name);
  });

  void it("refuses every variable it sets itself as a key's name", () => {
    for (const name of Object.keys(AgentKeys.TRUST_ENV))
      assert.equal(AgentKeys.isKeyName(name), false, name);
  });

  void it("intercepts MAX_HOSTS hosts at most, leaving out a key whole rather than in part", async () => {
    const many = Array.from(
      { length: AgentKeys.MAX_HOSTS + 1 },
      (_, i): AgentKeys.HeldKey => ({
        ...NPM,
        key: "r12.k" + String(i + 1),
        name: "TOKEN_" + String(i),
        hosts: ["h" + String(i) + ".example.com"],
      }),
    );
    const got = await AgentKeys.keysFor(OPENS, AGENT, many, NONE);
    assert.equal(got.hosts.size, AgentKeys.MAX_HOSTS);
    assert.equal(got.env["TOKEN_" + String(AgentKeys.MAX_HOSTS)], undefined);
  });
});

void describe("agentStart with keys", () => {
  void it("passes the stand-ins on by name, says there's an intercept, and can't be named over", () => {
    const { env = {} } = agentStart("image", ORIGIN, "key", {
      NPM_TOKEN: "npm_stand-in",
      NODE_EXTRA_CA_CERTS: AgentKeys.INTERCEPT_CA,
      GITHOST_URL: "https://elsewhere.example",
    });
    assert.equal(env["NPM_TOKEN"], "npm_stand-in");
    assert.equal(env["GITHOST_URL"], ORIGIN);
    assert.equal(env["GITHOST_INTERCEPT"], "1");
    assert.equal(
      env["GITHOST_PASS_ENV"],
      "NPM_TOKEN NODE_EXTRA_CA_CERTS GITHOST_URL",
    );
  });
});

const sealed = (): Promise<string> =>
  sealBox(
    JSON.stringify(ring.public),
    KeyPlace.boxContext("r12.k1", PLACE),
    REAL,
  );

void describe("askUse", () => {
  const QUESTION: KeyEgress.Question = {
    key: "r12.k1",
    host: "registry.npmjs.org",
    method: "GET",
    path: "/express",
    headers: [{ header: "authorization", how: "bearer" }],
  };

  void it("asks one use in keys-store's list form, as the engine for the agent", async () => {
    const box = await sealed();
    const { githost, asked } = githostWith(() =>
      Response.json({ answers: [{ may: true, box, where: PLACE }] }),
    );
    const answer = await AgentKeys.askUse(githost, AGENT, QUESTION);
    assert.deepEqual(answer, {
      may: true,
      box,
      where: { hosts: PLACE.hosts, headers: PLACE.headers },
    });
    assert.equal(asked[0]?.path, "/api/runner/keys/use");
    assert.deepEqual(asked[0].body, { uses: [QUESTION] });
  });

  void it("reads the id a restored key's box was sealed under, and nothing that isn't a key's id", async () => {
    const box = await sealed();
    const { githost } = githostWith(() =>
      Response.json({
        answers: [{ may: true, box, where: PLACE, sealedAs: "r7.3" }],
      }),
    );
    assert.deepEqual(await AgentKeys.askUse(githost, AGENT, QUESTION), {
      may: true,
      box,
      where: { hosts: PLACE.hosts, headers: PLACE.headers },
      sealedAs: "r7.3",
    });
    for (const sealedAs of [null, 7, "", "r7", "x.y"]) {
      const { githost: other } = githostWith(() =>
        Response.json({
          answers: [{ may: true, box, where: PLACE, sealedAs }],
        }),
      );
      await assert.rejects(AgentKeys.askUse(other, AGENT, QUESTION));
    }
  });

  void it("passes a refusal's words on", async () => {
    const { githost } = githostWith(() =>
      Response.json({ answers: [{ may: false, message: "taken away" }] }),
    );
    assert.deepEqual(await AgentKeys.askUse(githost, AGENT, QUESTION), {
      may: false,
      message: "taken away",
    });
  });

  void it("takes anything else for no answer, so the key isn't sent", async () => {
    const box = await sealed();
    for (const answer of [
      () => new Response("", { status: 503 }),
      () => new Response("", { status: 403 }),
      () => Response.json({ answers: [] }),
      () => Response.json({ answers: [{ may: false }, { may: false }] }),
      () => Response.json({ answers: [{ may: true, box }] }),
      () =>
        Response.json({
          answers: [{ may: true, box, where: { hosts: "x", headers: [] } }],
        }),
      () =>
        Response.json({
          answers: [
            {
              may: true,
              box,
              where: {
                hosts: PLACE.hosts,
                headers: [{ header: "authorization", how: "plain" }],
              },
            },
          ],
        }),
      () => Response.json({ answers: [{ may: "yes", box, where: PLACE }] }),
    ]) {
      const { githost } = githostWith(answer);
      await assert.rejects(AgentKeys.askUse(githost, AGENT, QUESTION));
    }
  });
});

void describe("the door with the engine's own questions", () => {
  void it("swaps the stand-in for the key, and stars it out of the answer", async () => {
    const box = await sealed();
    const { githost, asked } = githostWith(() =>
      Response.json({ answers: [{ may: true, box, where: PLACE }] }),
    );
    const { env, hosts } = await AgentKeys.keysFor(OPENS, AGENT, [NPM], NONE);
    const standIn = env["NPM_TOKEN"] ?? "";
    const sent: Request[] = [];
    const response = await KeyEgress.keyEgress(
      new Request("https://registry.npmjs.org/express", {
        headers: { authorization: "Bearer " + standIn },
      }),
      {
        who: AgentKeys.whoOf(AGENT),
        host: "registry.npmjs.org",
        standIns: hosts.get("registry.npmjs.org") ?? [],
        opens: OPENS,
        ask: (question) => AgentKeys.askUse(githost, AGENT, question),
        send: (request) => {
          sent.push(request);
          return Promise.resolve(new Response("you sent " + REAL));
        },
        sized: () => new TransformStream(),
      },
    );
    assert.equal(asked.length, 1);
    assert.equal(sent[0]?.headers.get("authorization"), "Bearer " + REAL);
    assert.equal(await response.text(), "you sent " + "*".repeat(REAL.length));
  });
});

void describe("a repository's mirror's key", () => {
  const MIRROR = { kind: "mirror", repoId: 12 } as const;

  void it("asks each use as the engine, anonymous, as the mirror, which the keys object checks", async () => {
    const box = await sealed();
    const { githost, asked } = githostWith(() =>
      Response.json({ answers: [{ may: true, box, where: PLACE }] }),
    );
    const question: KeyEgress.Question = {
      key: "r12.k1",
      host: "github.com",
      method: "POST",
      path: "/c9r/githost.git/git-receive-pack",
      headers: [{ header: "authorization", how: "basic" }],
    };
    await AgentKeys.askUse(githost, MIRROR, question);
    const [call] = asked;
    assert.ok(call !== undefined);
    assert.deepEqual(call.body, { mirror: 12, uses: [question] });
    const verify = await importIssuerKeys(
      keys.principalPublic,
      keys.servicePublic,
    );
    const opened = await getAuthClaims(
      new Request(ORIGIN, {
        headers: { authorization: "Bearer " + call.claim },
      }),
      { keys: verify, self: "api" },
    );
    const { acting } = requireService(opened, {
      iss: ["engine"],
      purpose: "mirror-key",
    });
    assert.deepEqual(acting, { kind: "anonymous" });
  });

  void it("makes a stand-in of its own, worth nothing to a job of the same repository or an agent", async () => {
    const mirror = await AgentKeys.keysFor(OPENS, MIRROR, [NPM], NONE);
    const again = await AgentKeys.keysFor(OPENS, MIRROR, [NPM], NONE);
    const job = await AgentKeys.keysFor(OPENS, JOB, [NPM], NONE);
    const agent = await AgentKeys.keysFor(OPENS, AGENT, [NPM], NONE);
    assert.equal(mirror.env["NPM_TOKEN"], again.env["NPM_TOKEN"]);
    assert.notEqual(mirror.env["NPM_TOKEN"], job.env["NPM_TOKEN"]);
    assert.notEqual(mirror.env["NPM_TOKEN"], agent.env["NPM_TOKEN"]);
    assert.equal(AgentKeys.whoOf(MIRROR), "the mirror of repository 12");
  });
});

void describe("a CI job's keys", () => {
  void it("asks each use as the engine, anonymous, naming the job, which the keys object checks", async () => {
    const box = await sealed();
    const { githost, asked } = githostWith(() =>
      Response.json({ answers: [{ may: true, box, where: PLACE }] }),
    );
    const question: KeyEgress.Question = {
      key: "r12.k1",
      host: "registry.npmjs.org",
      method: "GET",
      path: "/express",
      headers: [{ header: "authorization", how: "bearer" }],
    };
    await AgentKeys.askUse(githost, JOB, question);
    const [call] = asked;
    assert.ok(call !== undefined);
    assert.deepEqual(call.body, { job: 34, uses: [question] });
    const verify = await importIssuerKeys(
      keys.principalPublic,
      keys.servicePublic,
    );
    const opened = await getAuthClaims(
      new Request(ORIGIN, {
        headers: { authorization: "Bearer " + call.claim },
      }),
      { keys: verify, self: "api" },
    );
    const { acting } = requireService(opened, {
      iss: ["engine"],
      purpose: "job-key",
    });
    assert.deepEqual(acting, { kind: "anonymous" });
  });

  void it("makes stand-ins of its own, worth nothing to an agent or another job", async () => {
    const job = await AgentKeys.keysFor(OPENS, JOB, [NPM], NONE);
    const other = await AgentKeys.keysFor(
      OPENS,
      { kind: "job", repoId: 12, jobId: 35 },
      [NPM],
      NONE,
    );
    const agent = await AgentKeys.keysFor(OPENS, AGENT, [NPM], NONE);
    assert.notEqual(job.env["NPM_TOKEN"], other.env["NPM_TOKEN"]);
    assert.notEqual(job.env["NPM_TOKEN"], agent.env["NPM_TOKEN"]);
    assert.equal(AgentKeys.whoOf(JOB), "job 12/34");
  });

  void it("reads a job's list with care, as an agent's", () => {
    assert.deepEqual(
      AgentKeys.listedKeys([
        NPM,
        { ...NPM, shape: { prefix: "", length: 4, alphabet: "hex" } },
        "x",
        null,
      ]),
      [NPM],
    );
  });

  void it("starts the job's Container trusting the door only when it has keys", async () => {
    const { env: plain = {} } = await jobStart({
      image: "i",
      secret: "s".repeat(40),
      door: "12-34",
      instance: undefined,
    });
    assert.equal(plain["GITHOST_INTERCEPT"], undefined);
    const { env: withKeys = {} } = await jobStart({
      image: "i",
      secret: "s".repeat(40),
      door: "12-34",
      instance: undefined,
      env: AgentKeys.TRUST_ENV,
    });
    assert.equal(withKeys["GITHOST_INTERCEPT"], "1");
    assert.equal(
      withKeys["GITHOST_PASS_ENV"],
      Object.keys(AgentKeys.TRUST_ENV).join(" "),
    );
    assert.equal(withKeys["NODE_EXTRA_CA_CERTS"], AgentKeys.INTERCEPT_CA);
  });
});
