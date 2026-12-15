// auth's service scope: the routes its Worker serves itself, with no Domain entered (backend-service).
// Two kinds:
// - **Forwarded:** public URLs a browser or an OAuth client reaches. web (or mcp, or api) forwards
//   the request untouched and passes the response back untouched, Set-Cookie included: auth sets the
//   session cookie itself on these. Each front's forward table is checked by a test against
//   FORWARDED (routes.ts), so a forwarded path can't drift (the reference platform's Stripe webhook 404'd for that).
// - **Typed:** JSON routes the fronts call through auth's client, each with service claims naming its
//   issuer and purpose, and the principal it acts for.
//
// This file holds the typed routes' wire types.

/** The sign-in providers auth may be configured with. */
type ServiceProvider = "github" | "google" | "oidc";

/** Who may join: anyone, people at the listed email domains, or only the invited. */
type ServiceJoinMode = "open" | "domains" | "invite";

/** A plan as anyone may see it: never its Stripe ids. No subrequest: plans are configuration. */
interface ServicePublicPlan {
  readonly id: string;
  readonly label: string;
  /** What the operator wrote, e.g. "$10 a month"; "Free" for a plan with nothing to buy. */
  readonly price: string | null;
  readonly description: string | null;
  /** The limits the plan sets; a missing one is unlimited. */
  readonly limits: {
    readonly ciMinutes: number | null;
    readonly storage: number | null;
    readonly repositories: number | null;
    readonly agents: number | null;
  };
}

/** GET /signin/info: what the sign-in page shows, to anyone. */
interface ServiceSignInInfo {
  readonly name: string;
  readonly join: ServiceJoinMode;
  readonly providers: readonly {
    readonly id: ServiceProvider;
    readonly name: string;
  }[];
  /** Whether the first-administrator claim is still open. */
  readonly claimOpen: boolean;
  /** The instance's plans as a signed-out visitor sees them; null when it has none. */
  readonly plans: readonly ServicePublicPlan[] | null;
  /** Whether billing (Stripe) is configured. */
  readonly billing: boolean;
}

/** GET /signin/settings and PUT's body: the join policy (administrators only). */
interface ServiceSignInPolicy {
  readonly join: ServiceJoinMode;
  /** Allowed email domains (mode "domains"), lowercased, without "@". */
  readonly domains: readonly string[];
  /** Mode "open": only people whose provider verified an email address. */
  readonly verifiedEmail: boolean;
}

/** GET /signin/settings: the policy, the instance's name, its invites and who claimed it. */
interface ServiceSignInSettings extends ServiceSignInPolicy {
  readonly name: string;
  readonly claimed: { readonly accountId: number; readonly at: number } | null;
  readonly invites: readonly ServiceInvite[];
  readonly providers: readonly {
    readonly id: ServiceProvider;
    readonly name: string;
  }[];
}

/** An invitation to join, by email. */
interface ServiceInvite {
  /** Lowercased. */
  readonly email: string;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly usedBy: number | null;
  readonly usedAt: number | null;
}

/** POST /signin/invites. */
interface ServiceInviteBody {
  readonly email: string;
}

/** PUT /signin/instance. */
interface ServiceInstanceName {
  readonly name: string;
}

/** A person's linked external identity. */
interface ServiceIdentity {
  readonly provider: ServiceProvider;
  /** The OIDC issuer, or GitHub's web origin: a subject is unique only per issuer. */
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

/** GET /signin/identities: the signed-in person's linked identities. */
interface ServiceIdentityList {
  readonly identities: readonly ServiceIdentity[];
}

/**
 * POST /accounts: a new person or organization (an owned agent is made at its owner, POST /agents).
 * auth claims the login and id in the directory, then constructs the Account, which constructs its
 * Tenant. For an organization, `for` (the creator, from the claims) becomes its first owner.
 */
interface ServiceAccountCreateBody {
  readonly login: string;
  readonly type: "User" | "Organization";
  readonly name: string;
}

/** POST /accounts' answer. */
interface ServiceAccountCreated {
  readonly accountId: number;
  readonly login: string;
}

/** GET /oauth/request: what the consent page shows for an authorization request web holds. */
interface ServiceOAuthRequest {
  readonly clientId: string;
  /** The client's name, as its metadata document gives it, shortened for display. */
  readonly clientName: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  /** The resource the token will be for (the MCP endpoint). */
  readonly resource: string;
}

/** POST /oauth/consent: the signed-in person approves or denies a request. */
interface ServiceOAuthConsent {
  /** The request, as /oauth/authorize handed it to the consent page. */
  readonly request: string;
  readonly approve: boolean;
}

/** POST /oauth/consent's answer: where to send the browser (the client's redirect, with a code or an error). */
interface ServiceOAuthRedirect {
  readonly location: string;
}

/** A client the person has authorized (GET /connections). */
interface ServiceConnection {
  readonly id: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

/** GET /connections. */
interface ServiceConnectionList {
  readonly connections: readonly ServiceConnection[];
}

export type {
  ServiceProvider as Provider,
  ServiceJoinMode as JoinMode,
  ServiceSignInInfo as SignInInfo,
  ServicePublicPlan as PublicPlan,
  ServiceSignInPolicy as SignInPolicy,
  ServiceSignInSettings as SignInSettings,
  ServiceInvite as Invite,
  ServiceInviteBody as InviteBody,
  ServiceInstanceName as InstanceName,
  ServiceIdentity as Identity,
  ServiceIdentityList as IdentityList,
  ServiceAccountCreateBody as AccountCreateBody,
  ServiceAccountCreated as AccountCreated,
  ServiceOAuthRequest as OAuthRequest,
  ServiceOAuthConsent as OAuthConsent,
  ServiceOAuthRedirect as OAuthRedirect,
  ServiceConnection as Connection,
  ServiceConnectionList as ConnectionList,
};
