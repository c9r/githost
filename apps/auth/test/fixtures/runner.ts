// The runner aspect's contract fixtures: a person's or an organization's runners, a runner's
// credential to its seal, and the owner's pick for its agent's session. A fixture that reads or
// changes a runner finds `r1` registered at the account it calls (fixtures.test.ts SETUP); a raw
// `runner` credential is `r1`'s, registered at its `as`.

import type * as Runner from "../../src/runner/runner.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const runnerView: Runner.View = {
  id: "r1",
  name: "laptop",
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: ACCOUNTS.person,
  lastUsedAt: null,
  revokedAt: null,
  revokedBy: null,
  keyFound: null,
};

const register = {
  name: "a person registers a runner",
  method: "POST",
  route: "/runners",
  path: "/runners",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "laptop", kind: "local", capacity: null },
  status: 201,
  answer: { runner: runnerView, token: "ghn_" },
  match: [],
} satisfies Fixture<Runner.CreateBody, Runner.Created>;

const registerOrg = {
  name: "an organization's owner registers the organization a runner",
  method: "POST",
  route: "/runners",
  path: "/runners",
  account: "org",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "rack", kind: "local", capacity: 16 },
  status: 201,
  answer: {
    runner: { ...runnerView, name: "rack", capacity: 16 },
    token: "ghn_",
  },
  match: [],
} satisfies Fixture<Runner.CreateBody, Runner.Created>;

const registerElsewhere = {
  name: "someone else can't register a runner of mine",
  method: "POST",
  route: "/runners",
  path: "/runners",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { name: "spy", kind: "local", capacity: null },
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<Runner.CreateBody, Runner.Created>;

const list = {
  name: "a person lists their runners",
  method: "GET",
  route: "/runners",
  path: "/runners",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { runners: [runnerView], removed: [] },
  match: ["runners", "removed"],
} satisfies Fixture<null, Runner.List>;

const get = {
  name: "a person reads one of their runners",
  method: "GET",
  route: "/runners/:id",
  path: "/runners/r1",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: runnerView,
  match: ["id", "name", "kind", "capacity", "createdBy", "revokedAt"],
} satisfies Fixture<null, Runner.View>;

const getMissing = {
  name: "a runner that isn't there is a 404",
  method: "GET",
  route: "/runners/:id",
  path: "/runners/r9",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: { type: "not-found", message: "No such runner" },
  match: ["type"],
} satisfies Fixture<null, Runner.View>;

const resize = {
  name: "a person sizes their runner",
  method: "PUT",
  route: "/runners/:id/capacity",
  path: "/runners/r1/capacity",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { capacity: 8 },
  status: 200,
  answer: { ...runnerView, capacity: 8 },
  match: ["id", "capacity"],
} satisfies Fixture<Runner.Capacity, Runner.View>;

const capacity = {
  name: "a capacity past 64 is refused",
  method: "PUT",
  route: "/runners/:id/capacity",
  path: "/runners/r1/capacity",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { capacity: 65 },
  status: 422,
  answer: { type: "invalid", message: "capacity is 1 to 64" },
  match: ["type"],
} satisfies Fixture<Runner.Capacity, Runner.View>;

const allowAgent = {
  name: "a person lets their agent start agents on their computer",
  method: "PUT",
  route: "/runners/:id/allowed/:accountId",
  path: "/runners/r1/allowed/" + String(ACCOUNTS.agent),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    createdBy: ACCOUNTS.person,
    allowed: [
      { allowedId: ACCOUNTS.agent, addedBy: ACCOUNTS.person, addedAt: 0 },
    ],
  },
  match: ["createdBy"],
} satisfies Fixture<null, Runner.AllowedList>;

const allowedList = {
  name: "a person reads who may start agents on their computer",
  method: "GET",
  route: "/runners/:id/allowed",
  path: "/runners/r1/allowed",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { createdBy: ACCOUNTS.person, allowed: [] },
  match: ["createdBy", "allowed"],
} satisfies Fixture<null, Runner.AllowedList>;

const disallow = {
  name: "a person takes someone off their computer's list",
  method: "DELETE",
  route: "/runners/:id/allowed/:accountId",
  path: "/runners/r1/allowed/" + String(ACCOUNTS.agent),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { createdBy: ACCOUNTS.person, allowed: [] },
  match: ["createdBy", "allowed"],
} satisfies Fixture<null, Runner.AllowedList>;

const remove = {
  name: "a person removes their runner",
  method: "DELETE",
  route: "/runners/:id",
  path: "/runners/r1",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const verifyRunner = {
  name: "a runner's credential verifies to runner claims",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: null,
  status: 200,
  answer: { seal: "", runner: "r1", ownerId: ACCOUNTS.person },
  match: ["runner", "ownerId"],
} satisfies Fixture<null, Runner.Verified>;

const verifyOrgRunner = {
  name: "an organization's runner verifies as the organization's",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "org",
  caller: { kind: "raw", as: "org", token: "runner" },
  body: null,
  status: 200,
  answer: { seal: "", runner: "r1", ownerId: ACCOUNTS.org },
  match: ["runner", "ownerId"],
} satisfies Fixture<null, Runner.Verified>;

const verifyRemoved = {
  name: "a removed runner's credential mints nothing",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner-removed" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const verifyPersonal = {
  name: "a personal token isn't a runner credential",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "personal" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const leave = {
  name: "a runner removes itself with its own credential",
  method: "POST",
  route: "/runner/leave",
  path: "/runner/leave",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const leaveRemoved = {
  name: "a removed runner's credential removes nothing",
  method: "POST",
  route: "/runner/leave",
  path: "/runner/leave",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner-removed" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, null>;

const verifyNoContainer = {
  name: "the engine's claim for an agent with no container mints nothing",
  method: "POST",
  route: "/runner/container",
  path: "/runner/container",
  account: "person",
  caller: {
    kind: "service",
    iss: "engine",
    purpose: "container",
    for: "agent",
  },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const pick = {
  name: "the owner picks a runner for its agent's session",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  status: 200,
  answer: { picked: false, why: "none" },
  match: ["picked", "why"],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const picked = {
  name: "the owner's one runner is picked, though it hasn't been seen",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  status: 200,
  answer: {
    picked: true,
    id: "r1",
    name: "laptop",
    capacity: 4,
    live: 0,
    seenAt: null,
    online: false,
    container: null,
  },
  match: [
    "picked",
    "id",
    "name",
    "capacity",
    "live",
    "seenAt",
    "online",
    "container",
  ],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const pickNotOwned = {
  name: "a pick for an agent the owner doesn't own is a 404",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "stranger" },
  body: { agentId: ACCOUNTS.stranger, by: ACCOUNTS.person, runner: null },
  status: 404,
  answer: { type: "not-found", message: "Not an agent of this owner" },
  match: ["type"],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const RUNNER_FIXTURES = {
  register,
  registerOrg,
  registerElsewhere,
  list,
  get,
  getMissing,
  resize,
  capacity,
  allowAgent,
  allowedList,
  disallow,
  remove,
  verifyRunner,
  verifyOrgRunner,
  verifyRemoved,
  verifyPersonal,
  leave,
  leaveRemoved,
  verifyNoContainer,
  pick,
  picked,
  pickNotOwned,
};

export { RUNNER_FIXTURES };
