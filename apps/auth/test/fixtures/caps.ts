// The caps contract fixtures: the caps on what one account makes (docs/using/limits.md).

import type * as Caps from "../../src/caps/caps.ts";
import type { Error as FixtureError, Fixture } from "./fixture.ts";

const entry = (cap: number): Caps.Entry => ({
  cap,
  default: cap,
  changed: null,
});

const defaults: Caps.View["caps"] = {
  organizations: entry(10),
  agents: entry(500),
  tokens: entry(500),
  runners: entry(100),
  repositories: entry(1_000),
  requests: entry(100_000),
};

const CAPS_FIXTURES = {
  anAdministratorReadsAPersonSCaps: {
    name: "an administrator reads a person's caps",
    method: "GET",
    route: "/caps",
    path: "/caps",
    account: "person",
    caller: { kind: "seal", as: "admin", token: "session" },
    body: null,
    status: 200,
    answer: { caps: defaults, changes: [] },
    match: ["caps", "changes"],
  } satisfies Fixture<null, Caps.View>,
  aPersonReadsTheirOwnCaps: {
    name: "a person reads their own caps",
    method: "GET",
    route: "/caps",
    path: "/caps",
    account: "person",
    caller: { kind: "seal", as: "person", token: "full" },
    body: null,
    status: 200,
    answer: { caps: defaults, changes: [] },
    match: ["caps"],
  } satisfies Fixture<null, Caps.View>,
  aStrangerCanTReadThem: {
    name: "a stranger can't read another's caps",
    method: "GET",
    route: "/caps",
    path: "/caps",
    account: "person",
    caller: { kind: "seal", as: "stranger", token: "session" },
    body: null,
    status: 403,
    answer: { type: "forbidden", message: "" },
    match: ["type"],
  } satisfies Fixture<null, FixtureError>,
  anAdministratorSTokenCanTRaiseOne: {
    name: "an administrator's token can't raise a cap",
    method: "PUT",
    route: "/caps",
    path: "/caps",
    account: "person",
    caller: { kind: "seal", as: "admin", token: "full" },
    body: { caps: { agents: 1_000 }, reason: null },
    status: 403,
    answer: { type: "sign-in-required", message: "" },
    match: ["type"],
  } satisfies Fixture<Caps.Set, FixtureError>,
  aPersonCanTRaiseTheirOwn: {
    name: "a person can't raise their own cap",
    method: "PUT",
    route: "/caps",
    path: "/caps",
    account: "person",
    caller: { kind: "seal", as: "person", token: "session" },
    body: { caps: { agents: 1_000 }, reason: null },
    status: 403,
    answer: { type: "forbidden", message: "Must be a site administrator" },
    match: ["type", "message"],
  } satisfies Fixture<Caps.Set, FixtureError>,
  anAgentHasNoCapsOfItsOwn: {
    name: "an agent has no caps of its own",
    method: "PUT",
    route: "/caps",
    path: "/caps",
    account: "agent",
    caller: { kind: "seal", as: "admin", token: "session" },
    body: { caps: { agents: 1_000 }, reason: null },
    status: 422,
    answer: { type: "invalid", message: "" },
    match: ["type"],
  } satisfies Fixture<Caps.Set, FixtureError>,
};

export { CAPS_FIXTURES };
