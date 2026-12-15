// The service scope's contract fixtures: sign-in settings, identities, account creation and OAuth
// consent, as the fronts call them. A service route enters no Account, so `account` is null.

import type * as Service from "../../src/service/service.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const providers: Service.SignInInfo["providers"] = [
  { id: "github", name: "GitHub" },
];

const info = {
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
    billing: true,
  },
  match: ["name", "join", "providers", "claimOpen", "plans", "billing"],
} satisfies Fixture<null, Service.SignInInfo>;

const settings = {
  name: "an administrator reads the sign-in settings",
  method: "GET",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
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
} satisfies Fixture<null, Service.SignInSettings>;

const settingsRefused = {
  name: "someone not an administrator is refused the settings",
  method: "GET",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "person",
  },
  body: null,
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
} satisfies Fixture<null, Service.SignInSettings>;

const policy = {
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
} satisfies Fixture<Service.SignInPolicy, Service.SignInPolicy>;

const policyKeepingVerified = {
  name: "an administrator opens joining, leaving out verifiedEmail, which keeps it",
  method: "PUT",
  route: "/service/signin/settings",
  path: "/service/signin/settings",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "admin", for: "admin" },
  body: { join: "open", domains: [] },
  status: 200,
  answer: { join: "open", domains: [], verifiedEmail: true },
  match: ["join", "domains", "verifiedEmail"],
} satisfies Fixture<Service.SignInPolicyChange, Service.SignInPolicy>;

const instance = {
  name: "an administrator names the instance",
  method: "PUT",
  route: "/service/signin/instance",
  path: "/service/signin/instance",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
  body: { name: "Example's githost" },
  status: 200,
  answer: { name: "Example's githost" },
  match: ["name"],
} satisfies Fixture<Service.InstanceName, Service.InstanceName>;

const invite = {
  name: "an administrator invites someone",
  method: "POST",
  route: "/service/signin/invites",
  path: "/service/signin/invites",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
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
} satisfies Fixture<Service.InviteBody, Service.Invite>;

const uninvite = {
  name: "an administrator withdraws an invitation",
  method: "DELETE",
  route: "/service/signin/invites/:email",
  path: "/service/signin/invites/hubot%40example.com",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const signInLink = {
  name: "an administrator issues a person a one-time sign-in link",
  method: "POST",
  route: "/service/signin/links",
  path: "/service/signin/links",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
  body: { login: "Mona", hours: 24 },
  status: 201,
  answer: {
    login: "mona",
    url: "http://127.0.0.1:8787/signin/link?code=<code>",
    expiresAt: "2026-12-15T00:00:00.000Z",
  },
  match: ["login"],
} satisfies Fixture<Service.SignInLinkBody, Service.SignInLink>;

const signInLinkRevoke = {
  name: "an administrator revokes a person's sign-in link",
  method: "DELETE",
  route: "/service/signin/links/:login",
  path: "/service/signin/links/mona",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "admin",
    for: null,
    on: "admin",
  },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const siteAdmin = {
  name: "a front asks whether its caller is a site administrator",
  method: "GET",
  route: "/service/site-admin",
  path: "/service/site-admin",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "admin", for: "admin" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const siteAdminRefused = {
  ...siteAdmin,
  name: "a person who isn't one is refused",
  caller: { kind: "service", iss: "api", purpose: "admin", for: "person" },
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
} satisfies Fixture<null, { message: string }>;

const identities = {
  name: "a person lists their identities",
  method: "GET",
  route: "/service/signin/identities",
  path: "/service/signin/identities",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "identities",
    for: null,
    on: "person",
  },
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
} satisfies Fixture<null, Service.IdentityList>;

const unlinkLast = {
  name: "unlinking the last way in is refused",
  method: "DELETE",
  route: "/service/signin/identities/:provider/:subject",
  path: "/service/signin/identities/github/583231",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "identities",
    for: null,
    on: "person",
  },
  body: null,
  status: 409,
  answer: { message: "This is the only way to sign in to this account" },
  match: ["message"],
} satisfies Fixture<null, null>;

const createOrg = {
  name: "a person creates an organization",
  method: "POST",
  route: "/service/accounts",
  path: "/service/accounts",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "create",
    for: null,
    on: "person",
  },
  body: { login: "octo-labs", type: "Organization", name: "Octo Labs" },
  status: 201,
  answer: { accountId: 105, login: "octo-labs" },
  match: ["login"],
} satisfies Fixture<Service.AccountCreateBody, Service.AccountCreated>;

const createTaken = {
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
} satisfies Fixture<Service.AccountCreateBody, Service.AccountCreated>;

const createPersonRefused = {
  name: "only an administrator creates a person directly",
  method: "POST",
  route: "/service/accounts",
  path: "/service/accounts",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "create",
    for: null,
    on: "person",
  },
  body: { login: "hubot", type: "User", name: "Hubot" },
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
} satisfies Fixture<Service.AccountCreateBody, Service.AccountCreated>;

const consent = {
  name: "consenting to a request that expired (or was never /oauth/authorize's) is gone",
  method: "POST",
  route: "/service/oauth/consent",
  path: "/service/oauth/consent",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "consent",
    for: null,
    on: "person",
  },
  body: { request: "signed-request", approve: true },
  status: 410,
  answer: {
    message: "This request has expired: start connecting again from the client",
  },
  match: ["message"],
} satisfies Fixture<Service.OAuthConsent, null>;

const connections = {
  name: "a person lists their connections",
  method: "GET",
  route: "/service/connections",
  path: "/service/connections",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "connections",
    for: null,
    on: "person",
  },
  body: null,
  status: 200,
  answer: { connections: [] },
  match: ["connections"],
} satisfies Fixture<null, Service.ConnectionList>;

const disconnect = {
  name: "disconnecting a client someone else authorized is not found",
  method: "DELETE",
  route: "/service/connections/:id",
  path: "/service/connections/c1",
  account: null,
  caller: {
    kind: "service",
    iss: "web",
    purpose: "connections",
    for: null,
    on: "stranger",
  },
  body: null,
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
} satisfies Fixture<null, null>;

const acceptanceAgent = {
  name: "the acceptance interface makes an agent",
  method: "POST",
  route: "/service/acceptance/agents",
  path: "/service/acceptance/agents",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "acceptance", for: null },
  body: { name: "_writer.1" },
  status: 201,
  answer: { name: "_writer.1", accountId: 2 ** 40, token: "ghp_…" },
  match: ["name"],
} satisfies Fixture<Service.AcceptanceAgentBody, Service.AcceptanceAgent>;

const acceptanceAgentBadName = {
  name: "the acceptance interface's names keep its rule",
  method: "POST",
  route: "/service/acceptance/agents",
  path: "/service/acceptance/agents",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "acceptance", for: null },
  body: { name: "-dash" },
  status: 422,
  answer: {
    type: "invalid",
    message:
      "name: letters, digits, '.', '_' and '-', at most 100, not starting with '.' or '-'",
  },
  match: ["type"],
} satisfies Fixture<Service.AcceptanceAgentBody, null>;

const identityRestore = {
  name: "an administrator restores a person's identity from a backup",
  method: "POST",
  route: "/service/signin/accounts/:login/identities",
  path: "/service/signin/accounts/Mona/identities",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "admin", for: "admin" },
  body: {
    provider: "github",
    issuer: "https://github.com",
    subject: "583231",
    email: "mona@example.com",
    createdAt: 1000,
    lastUsedAt: 2000,
  },
  status: 201,
  answer: { provider: "github", subject: "583231", status: "linked" },
  match: ["provider", "subject", "status"],
} satisfies Fixture<Service.IdentityRestoreBody, Service.IdentityRestored>;

const SERVICE_FIXTURES = {
  acceptanceAgent,
  acceptanceAgentBadName,
  info,
  settings,
  settingsRefused,
  policy,
  policyKeepingVerified,
  instance,
  invite,
  uninvite,
  signInLink,
  signInLinkRevoke,
  siteAdmin,
  siteAdminRefused,
  identities,
  identityRestore,
  unlinkLast,
  createOrg,
  createTaken,
  createPersonRefused,
  consent,
  connections,
  disconnect,
};

export { SERVICE_FIXTURES };
