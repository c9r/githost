// The ratelimit and agent-resolution contract fixtures.

import type * as Agents from "../../src/agents/agents.ts";
import type * as Rate from "@githost/lib/ratelimit";
import {
  ACCOUNTS,
  credentialHash,
  type Error as FixtureError,
  type Fixture,
} from "./fixture.ts";

const bucket = (limit: number, used: number): Rate.Bucket => ({
  limit,
  used,
  remaining: limit - used,
  reset: 0,
});

const fresh: Rate.State = {
  core: bucket(5000, 0),
  graphql: bucket(5000, 0),
  web: bucket(2000, 0),
  resource: "core",
  refused: null,
  retryAfter: 0,
};

const meter: Rate.Meter = {
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
};

const RATELIMIT_FIXTURES = {
  aFrontChargesARequestOnASealItHolds: {
    name: "a front charges a request on a seal it holds, and answers the state",
    method: "POST",
    route: "/rate/charge",
    path: "/rate/charge",
    account: "person",
    caller: {
      kind: "service",
      iss: "api",
      purpose: "rate",
      for: null,
      on: "person",
    },
    body: { meter, credential: credentialHash("person", "personal") },
    status: 200,
    answer: { ...fresh, core: bucket(5000, 1) },
    match: ["resource", "refused", "retryAfter"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    Rate.State
  >,
  aChargeOnARevokedCredentialIsRefused: {
    name: "a charge for a credential revoked since its seal was made is refused 401",
    method: "POST",
    route: "/rate/charge",
    path: "/rate/charge",
    account: "person",
    caller: {
      kind: "service",
      iss: "api",
      purpose: "rate",
      for: null,
      on: "person",
    },
    body: { meter, credential: credentialHash("person", "revoked") },
    status: 401,
    answer: { type: "bad_credentials", message: "Bad credentials" },
    match: ["type"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    FixtureError
  >,
  aChargeOnAnotherAccountSSealIsRefused: {
    name: "a charge on another account's seal is refused",
    method: "POST",
    route: "/rate/charge",
    path: "/rate/charge",
    account: "person",
    caller: {
      kind: "service",
      iss: "api",
      purpose: "rate",
      for: null,
      on: "stranger",
    },
    body: { meter, credential: credentialHash("person", "personal") },
    status: 403,
    answer: { type: "forbidden", message: "Not allowed" },
    match: ["type"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    Rate.State
  >,
  gitChargesACachedSealThroughAuthService: {
    name: "git charges a request it serves on a cached seal through auth, to the seal's account",
    method: "POST",
    route: "/service/rate/charge",
    path: "/service/rate/charge",
    account: null,
    caller: {
      kind: "service",
      iss: "git",
      purpose: "rate",
      for: null,
      on: "person",
    },
    body: { meter, credential: credentialHash("person", "personal") },
    status: 200,
    answer: { ...fresh, core: bucket(5000, 1) },
    match: ["resource", "refused", "retryAfter"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    Rate.State
  >,
  gitSChargeOnARevokedCredentialIsRefused: {
    name: "git's charge for a credential revoked since it cached the seal is refused 401",
    method: "POST",
    route: "/service/rate/charge",
    path: "/service/rate/charge",
    account: null,
    caller: {
      kind: "service",
      iss: "git",
      purpose: "rate",
      for: null,
      on: "person",
    },
    body: { meter, credential: credentialHash("person", "revoked") },
    status: 401,
    answer: { type: "bad_credentials", message: "Bad credentials" },
    match: ["type"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    FixtureError
  >,
  aServiceChargeNotOnASealIsForbidden: {
    name: "a charge through auth that isn't on a principal's seal is refused",
    method: "POST",
    route: "/service/rate/charge",
    path: "/service/rate/charge",
    account: null,
    caller: { kind: "service", iss: "git", purpose: "rate", for: null },
    body: { meter, credential: credentialHash("person", "personal") },
    status: 403,
    answer: { type: "forbidden", message: "A charge is on a principal's seal" },
    match: ["type"],
  } satisfies Fixture<
    { readonly meter: Rate.Meter; readonly credential: string },
    FixtureError
  >,
  aFrontChargesAConditionalRequestThatAnswered200: {
    name: "a front charges a conditional request that answered 200",
    method: "POST",
    route: "/rate/late",
    path: "/rate/late",
    account: "person",
    caller: { kind: "service", iss: "api", purpose: "rate", for: "person" },
    body: { tokenId: null, resource: "core", cost: 1 },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<Rate.LateCharge, null>,
  aLateChargeForAnotherAccountIsRefused: {
    name: "a late charge for another account is refused",
    method: "POST",
    route: "/rate/late",
    path: "/rate/late",
    account: "person",
    caller: { kind: "service", iss: "api", purpose: "rate", for: "stranger" },
    body: { tokenId: null, resource: "core", cost: 1 },
    status: 403,
    answer: { type: "forbidden", message: "Not allowed" },
    match: ["type"],
  } satisfies Fixture<Rate.LateCharge, null>,
  anAdministratorReadsTheBuckets: {
    name: "an administrator reads the buckets",
    method: "GET",
    route: "/rate",
    path: "/rate",
    account: "person",
    caller: { kind: "seal", as: "admin", token: "session" },
    body: null,
    status: 200,
    answer: { caps: null, state: fresh },
    match: ["caps"],
  } satisfies Fixture<null, Rate.View>,
  anAgentSPersonOwnerCapsCore: {
    name: "an agent's person owner caps core",
    method: "PUT",
    route: "/rate",
    path: "/rate",
    account: "agent",
    caller: { kind: "seal", as: "person", token: "session" },
    body: {
      caps: {
        core: 1000,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
    },
    status: 200,
    answer: {
      caps: {
        core: 1000,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
      state: { ...fresh, core: bucket(1000, 0) },
    },
    match: ["caps"],
  } satisfies Fixture<Rate.CapsChange, Rate.View>,
  anOwnerCanTSetTheSecondaryLimit: {
    name: "an owner can't set the secondary limit",
    method: "PUT",
    route: "/rate",
    path: "/rate",
    account: "agent",
    caller: { kind: "seal", as: "person", token: "session" },
    body: {
      caps: {
        core: null,
        graphql: null,
        writesPerMinute: 10,
        writesPerHour: null,
      },
    },
    status: 403,
    answer: { type: "forbidden", message: "Not allowed" },
    match: ["type"],
  } satisfies Fixture<Rate.CapsChange, Rate.View>,
  anAgentLeasesFromItsOwnerSSharedBucket: {
    name: "an agent leases from its owner's shared bucket",
    method: "POST",
    route: "/rate/lease",
    path: "/rate/lease",
    account: "person",
    caller: { kind: "service", iss: "auth", purpose: "lease", for: "agent" },
    body: { resource: "core", want: 500 },
    status: 200,
    answer: { granted: 200, limit: 100_000, used: 200, reset: 0 },
    match: ["granted", "limit", "used"],
  } satisfies Fixture<
    { resource: "core"; want: number },
    { granted: number; limit: number; used: number; reset: number }
  >,
  aStrangerCanTLeaseFromIt: {
    name: "a stranger can't lease from an owner's shared bucket",
    method: "POST",
    route: "/rate/lease",
    path: "/rate/lease",
    account: "person",
    caller: { kind: "service", iss: "auth", purpose: "lease", for: "stranger" },
    body: { resource: "core", want: 200 },
    status: 403,
    answer: { type: "forbidden", message: "" },
    match: ["type"],
  } satisfies Fixture<{ resource: "core"; want: number }, FixtureError>,
  aFrontResolvesOwnerNameAtTheOwner: {
    name: "a front resolves owner/name at the owner",
    method: "GET",
    route: "/agents/:name",
    path: "/agents/scout",
    account: "person",
    caller: { kind: "service", iss: "api", purpose: "resolve", for: null },
    body: null,
    status: 200,
    answer: {
      accountId: ACCOUNTS.agent,
      ownerId: ACCOUNTS.person,
      name: "scout",
      login: "mona/scout",
      revoked: false,
    },
    match: ["accountId", "ownerId", "name", "login", "revoked"],
  } satisfies Fixture<null, Agents.Key>,
  aMadeUpNameIsTheSame404AsAHiddenOne: {
    name: "a made-up name is the same 404 as a hidden one",
    method: "GET",
    route: "/agents/:name",
    path: "/agents/nobody",
    account: "person",
    caller: { kind: "service", iss: "api", purpose: "resolve", for: null },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "Not Found" },
    match: ["type", "message"],
  } satisfies Fixture<null, Agents.Key>,
};

export { RATELIMIT_FIXTURES };
