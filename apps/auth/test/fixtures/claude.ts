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

const loginAsk = {
  name: "an agent with no container here isn't given the Claude login",
  method: "POST",
  route: "/claude-login",
  path: "/claude-login",
  account: "person",
  caller: ENGINE,
  body: { boot: LOGIN_BOOT },
  status: 200,
  answer: { kind: "refused" },
  match: ["kind"],
} satisfies Fixture<Claude.LoginAsk, Claude.LoginGiven>;

const loginPut = {
  name: "an agent with no container here can't put a refreshed Claude login",
  method: "PUT",
  route: "/claude-login",
  path: "/claude-login",
  account: "person",
  caller: ENGINE,
  body: {
    boot: LOGIN_BOOT,
    generation: 1,
    box: "stand-in-box-refreshed",
    expiresAt: 2_000,
  },
  status: 200,
  answer: { kind: "refused" },
  match: ["kind"],
} satisfies Fixture<Claude.LoginPut, Claude.LoginHeld>;

const loginRenew = {
  name: "an agent with no container here can't renew the Claude login's lease",
  method: "POST",
  route: "/claude-login/lease",
  path: "/claude-login/lease",
  account: "person",
  caller: ENGINE,
  body: { boot: LOGIN_BOOT, generation: 1 },
  status: 200,
  answer: { kind: "refused" },
  match: ["kind"],
} satisfies Fixture<Claude.LoginRenew, Claude.LoginHeld>;

const loginRelease = {
  name: "letting go of a Claude login lease nobody holds is no error",
  method: "DELETE",
  route: "/claude-login/lease",
  path: "/claude-login/lease",
  account: "person",
  caller: ENGINE,
  body: { boot: LOGIN_BOOT },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<{ readonly boot: string }, null>;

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

const loginSeed = {
  name: "a person who isn't this githost's administrator can't set a Claude login",
  method: "PUT",
  route: "/claude-login/seed",
  path: "/claude-login/seed",
  account: "person",
  caller: { kind: "seal", as: "person", token: "full" },
  body: {
    login: {
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-stand-in-access",
        refreshToken: "sk-ant-ort01-stand-in-refresh",
        expiresAt: 1_000,
      },
    },
  },
  status: 403,
  answer: { type: "forbidden" },
  match: ["type"],
} satisfies Fixture<{ readonly login: unknown }, unknown>;

const loginForget = {
  name: "forgetting a Claude login that isn't kept is no error",
  method: "DELETE",
  route: "/claude-login/seed",
  path: "/claude-login/seed",
  account: "person",
  caller: { kind: "seal", as: "person", token: "full" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const CLAUDE_FIXTURES = {
  give,
  giveElsewhere,
  none,
  remove,
  spend,
  loginHolding,
  loginSeed,
  loginForget,
  loginAsk,
  loginPut,
  loginRenew,
  loginRelease,
};

export { CLAUDE_FIXTURES };
