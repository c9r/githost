// The claude aspect's contract fixtures: giving, seeing and removing the Claude key an account's
// agents run on, and the engine asking to spend on it. The key here is a stand-in.
import type * as Claude from "../../src/claude/claude.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const give = {
  name: "a person gives a Claude key, and isn't shown it back",
  method: "PUT",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { key: "sk-ant-stand-in-a" },
  status: 200,
  answer: {
    key: { kind: "key", addedBy: ACCOUNTS.person, addedAt: 0 },
    containers: true,
    tokens: false,
  },
  match: [],
} satisfies Fixture<Claude.KeyBody, Claude.KeyAnswer>;

const giveElsewhere = {
  name: "someone else can't give my agents a Claude key",
  method: "PUT",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { key: "sk-ant-stand-in-a" },
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<Claude.KeyBody, Claude.KeyAnswer>;

const none = {
  name: "a person with no Claude key is told there's none",
  method: "GET",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { key: null, containers: true, tokens: false },
  match: ["key", "containers"],
} satisfies Fixture<null, Claude.KeyAnswer>;

const remove = {
  name: "removing a Claude key that isn't there is no error",
  method: "DELETE",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const here = {
  name: "a person is told whether an agent could run in githost's container",
  method: "GET",
  route: "/claude",
  path: "/claude",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { containers: true, credential: null },
  match: ["containers", "credential"],
} satisfies Fixture<null, Claude.Here>;

const hereElsewhere = {
  name: "someone else isn't told what my agents run on",
  method: "GET",
  route: "/claude",
  path: "/claude",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: null,
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<null, unknown>;

const spend = {
  name: "an agent with no container here spends nothing",
  method: "POST",
  route: "/claude/spend",
  path: "/claude/spend",
  account: "person",
  caller: {
    kind: "service",
    iss: "engine",
    purpose: "container",
    for: "agent",
  },
  body: null,
  status: 200,
  answer: {
    may: false,
    why: "agent",
    message: "This agent is revoked, or has no container here",
  },
  match: ["may", "why"],
} satisfies Fixture<null, Claude.Spend>;

const LOGIN_BOOT = "11111111-1111-4111-8111-111111111111";

/** The engine's claim for the person's agent, which has no container runner in the replay. */
const ENGINE = {
  kind: "service",
  iss: "engine",
  purpose: "container",
  for: "agent",
} as const;

const loginStanding = {
  name: "an agent with no container here may not hold its person's login",
  method: "POST",
  route: "/claude-login/standing",
  path: "/claude-login/standing",
  account: "person",
  caller: ENGINE,
  body: { carry: false, boot: LOGIN_BOOT },
  status: 200,
  answer: { may: false, agent: null },
  match: ["may", "agent"],
} satisfies Fixture<Claude.LoginStandingAsk, Claude.LoginStanding>;

const loginForgetOld = {
  name: "an agent with no container here can't forget the old store's login",
  method: "DELETE",
  route: "/claude-login/old",
  path: "/claude-login/old",
  account: "person",
  caller: ENGINE,
  body: null,
  status: 403,
  answer: { type: "forbidden" },
  match: ["type"],
} satisfies Fixture<null, unknown>;

const loginHolding = {
  name: "a person with no Claude login kept is told so, and of no holder",
  method: "GET",
  route: "/claude-login",
  path: "/claude-login",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { kept: false, holder: null },
  match: ["kept", "holder"],
} satisfies Fixture<null, Claude.LoginHolding>;

const CLAUDE_FIXTURES = {
  give,
  giveElsewhere,
  none,
  remove,
  here,
  hereElsewhere,
  spend,
  loginHolding,
  loginStanding,
  loginForgetOld,
};

export { CLAUDE_FIXTURES };
