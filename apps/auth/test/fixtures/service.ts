// The service scope's contract fixtures: sign-in settings, identities, account creation and OAuth
// consent, as the fronts call them. A service route enters no Account, so `account` is null.

import type * as Service from "../../src/service/service.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const providers: Service.SignInInfo["providers"] = [
  { id: "github", name: "GitHub" },
];

const info: Fixture<null, Service.SignInInfo> = {
  name: "the sign-in page's info, to anyone",
  method: "GET",
  route: "/service/signin/info",
  path: "/service/signin/info",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "sign-in", for: null },
  body: null,
  status: 200,
  answer: {
    name: "githost",
    join: "invite",
    providers,
    claimOpen: false,
    plans: [
      {
        id: "free",
        label: "Free",
        price: "Free",
        description: null,
        limits: {
          ciMinutes: 2000,
          storage: 1e9,
          repositories: null,
          agents: 10,
        },
      },
    ],
    billing: false,
  },
  match: ["name", "join", "providers", "claimOpen", "plans", "billing"],
};

const settings: Fixture<null, Service.SignInSettings> = {
  name: "an administrator reads the sign-in settings",
  method: "GET",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "admin", for: "admin" },
  body: null,
  status: 200,
  answer: {
    name: "githost",
    join: "invite",
    domains: [],
    verifiedEmail: true,
    claimed: { accountId: ACCOUNTS.admin, at: 0 },
    invites: [],
    providers,
  },
  match: ["name", "join", "domains", "verifiedEmail", "invites", "providers"],
};

const settingsRefused: Fixture<null, Service.SignInSettings> = {
  name: "someone not an administrator is refused the settings",
  method: "GET",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "admin", for: "person" },
  body: null,
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
};

const policy: Fixture<Service.SignInPolicy, Service.SignInPolicy> = {
  name: "an administrator opens joining to a domain",
  method: "PUT",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "admin", for: "admin" },
  body: { join: "domains", domains: ["example.com"], verifiedEmail: true },
  status: 200,
  answer: { join: "domains", domains: ["example.com"], verifiedEmail: true },
  match: ["join", "domains", "verifiedEmail"],
};

const instance: Fixture<Service.InstanceName, Service.InstanceName> = {
  name: "an administrator names the instance",
  method: "PUT",
  route: "/service/signin/instance",
  path: "/service/signin/instance",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "admin", for: "admin" },
  body: { name: "Example's githost" },
  status: 200,
  answer: { name: "Example's githost" },
  match: ["name"],
};

const invite: Fixture<Service.InviteBody, Service.Invite> = {
  name: "an administrator invites someone",
  method: "POST",
  route: "/service/signin/invites",
  path: "/service/signin/invites",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "admin", for: "admin" },
  body: { email: "Hubot@Example.com" },
  status: 201,
  answer: {
    email: "hubot@example.com",
    invitedBy: ACCOUNTS.admin,
    createdAt: 0,
    usedBy: null,
    usedAt: null,
  },
  match: ["email", "invitedBy", "usedBy", "usedAt"],
};

const uninvite: Fixture<null, null> = {
  name: "an administrator withdraws an invitation",
  method: "DELETE",
  route: "/service/signin/invites/:email",
  path: "/service/signin/invites/hubot%40example.com",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "admin", for: "admin" },
  body: null,
  status: 204,
  answer: null,
  match: [],
};

const identities: Fixture<null, Service.IdentityList> = {
  name: "a person lists their identities",
  method: "GET",
  route: "/service/signin/identities",
  path: "/service/signin/identities",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "identities", for: "person" },
  body: null,
  status: 200,
  answer: {
    identities: [
      {
        provider: "github",
        issuer: "https://github.com",
        subject: "583231",
        email: "mona@example.com",
        createdAt: 0,
        lastUsedAt: null,
      },
    ],
  },
  match: ["identities"],
};

const unlinkLast: Fixture<null, null> = {
  name: "unlinking the last way in is refused",
  method: "DELETE",
  route: "/service/signin/identities/:provider/:subject",
  path: "/service/signin/identities/github/583231",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "identities", for: "person" },
  body: null,
  status: 409,
  answer: { message: "This is the only way to sign in to this account" },
  match: ["message"],
};

const createOrg: Fixture<Service.AccountCreateBody, Service.AccountCreated> = {
  name: "a person creates an organization",
  method: "POST",
  route: "/service/accounts",
  path: "/service/accounts",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "create", for: "person" },
  body: { login: "octo-org", type: "Organization", name: "Octo" },
  status: 201,
  answer: { accountId: 105, login: "octo-org" },
  match: ["login"],
};

const createTaken: Fixture<Service.AccountCreateBody, Service.AccountCreated> =
  {
    name: "a login already claimed is refused",
    method: "POST",
    route: "/service/accounts",
    path: "/service/accounts",
    account: null,
    caller: { kind: "service", iss: "api", purpose: "create", for: "person" },
    body: { login: "mona", type: "Organization", name: "Mona's" },
    status: 422,
    answer: { type: "already_exists", message: "Login is taken" },
    match: ["type"],
  };

const createPersonRefused: Fixture<
  Service.AccountCreateBody,
  Service.AccountCreated
> = {
  name: "only an administrator creates a person directly",
  method: "POST",
  route: "/service/accounts",
  path: "/service/accounts",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "create", for: "person" },
  body: { login: "hubot", type: "User", name: "Hubot" },
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
};

const consent: Fixture<Service.OAuthConsent, Service.OAuthRedirect> = {
  name: "a person approves an OAuth client",
  method: "POST",
  route: "/service/oauth/consent",
  path: "/service/oauth/consent",
  account: null,
  caller: { kind: "service", iss: "web", purpose: "consent", for: "person" },
  body: { request: "signed-request", approve: true },
  status: 200,
  answer: { location: "http://127.0.0.1:33418/callback?code=c&state=s" },
  match: [],
};

const connections: Fixture<null, Service.ConnectionList> = {
  name: "a person lists their connections",
  method: "GET",
  route: "/service/connections",
  path: "/service/connections",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "connections",
    for: "person",
  },
  body: null,
  status: 200,
  answer: { connections: [] },
  match: ["connections"],
};

const disconnect: Fixture<null, null> = {
  name: "disconnecting a client someone else authorized is not found",
  method: "DELETE",
  route: "/service/connections/:id",
  path: "/service/connections/c1",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "connections",
    for: "stranger",
  },
  body: null,
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
};

const SERVICE_FIXTURES = [
  info,
  settings,
  settingsRefused,
  policy,
  instance,
  invite,
  uninvite,
  identities,
  unlinkLast,
  createOrg,
  createTaken,
  createPersonRefused,
  consent,
  connections,
  disconnect,
] as const;

export { SERVICE_FIXTURES };
