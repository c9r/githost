// auth's service scope: the routes its Worker serves itself, with no Domain entered (backend-service).
// Two kinds:
// - **Public:** the credential endpoints a browser, a provider, an OAuth client or Stripe reaches,
//   on the apex by Cloudflare route (routes.ts PUBLIC_PATTERNS and PUBLIC_ROUTES). auth renders no
//   HTML: each answers a redirect or JSON, and sets or clears the session cookie itself.
// - **Typed:** JSON routes under /service, which no public pattern takes, called by the fronts
//   through auth's client with service claims naming the issuer, the purpose and the principal.
//
// This file holds the typed routes' wire types and the error codes the public ones redirect with.

/** The sign-in providers auth may be configured with. */
type ServiceProvider = "github" | "google" | "oidc";

/** Who may join: anyone, people at the listed email domains, or only the invited. */
type ServiceJoinMode = "open" | "domains" | "invite";

/**
 * The codes auth's sign-in endpoints put in `/signin?error=<code>`. web says each as a sentence a
 * person can act on, and its test fails on a code it has no sentence for.
 */
const SIGNIN_ERRORS = [
  /** The flow state expired, or the sign-in didn't start in this browser. */
  "state",
  /** The person canceled at the provider. */
  "denied",
  /** The provider couldn't be reached, or answered unexpectedly. */
  "provider",
  /** The provider refused the code (used already, perhaps). */
  "code",
  /** The provider's ID token didn't verify. */
  "token",
  /** The ID token's nonce wasn't this sign-in's. */
  "nonce",
  /** The sign-in took too long. */
  "expired",
  /** That provider isn't configured on this instance. */
  "disabled",
  /** The sign-in didn't start on this site. */
  "cross_site",
  /** The account can't sign in (revoked or retired). */
  "account",
  /** The identity is already linked to this account. */
  "linked",
  /** The session changed while linking. */
  "session",
  /** A token opened the session, and a token links nothing: the identity would outlive it. */
  "token_session",
  /** The identity is linked to another account. */
  "linked_other",
  /** The account has as many identities as it may. */
  "linked_full",
  /** Shed: too many attempts from this address. */
  "busy",
  /** The sign-in started at another address for this instance than its public one. */
  "host",
  /** The sign-in link expired, was used already, or was replaced or revoked. */
  "link",
  /** An agent's browser sign-in code was wrong, used, or expired (browser-signin.ts). */
  "agent_code",
] as const;
type ServiceSignInError = (typeof SIGNIN_ERRORS)[number];

/** The codes POST /signin/join puts in `/join?error=<code>`. */
const JOIN_ERRORS = [
  /** The login is taken. */
  "taken",
  /** The login isn't a valid one, or is reserved. */
  "invalid",
  /** The pending sign-in expired: start again. */
  "state",
  /** Shed. */
  "busy",
] as const;
type ServiceJoinError = (typeof JOIN_ERRORS)[number];

/** Why auth refused someone new, in `/join/refused?reason=<reason>`. */
const JOIN_REFUSALS = [
  /** The instance admits only the invited, and they weren't. */
  "invite",
  /** None of their verified addresses is at a domain the instance admits. */
  "domain",
  /** The instance asks for a verified address, and the provider gave none. */
  "email_unverified",
  /** Another person signs in with that address: sign in as them, and link this one. */
  "email_in_use",
] as const;
type ServiceJoinRefusal = (typeof JOIN_REFUSALS)[number];

/** POST /service/acceptance/agents: the acceptance interface's new agent (api's POST /acceptance/agents). */
interface ServiceAcceptanceAgentBody {
  readonly name: string;
}

/** The agent made, and its token, shown once. */
interface ServiceAcceptanceAgent {
  readonly name: string;
  readonly accountId: number;
  readonly token: string;
}

/** The codes POST /signin/claim puts in `/join/claim?error=<code>`. */
const CLAIM_ERRORS = [
  /** The claim code is wrong. */
  "code",
  /** Someone has claimed the instance already. */
  "claimed",
  /** Not signed in. */
  "session",
  /** Shed. */
  "busy",
] as const;
type ServiceClaimError = (typeof CLAIM_ERRORS)[number];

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

/** PUT /signin/settings' body: the join policy; an omitted verifiedEmail keeps the current one, as main's did. */
interface ServiceSignInPolicyChange {
  readonly join: ServiceJoinMode;
  readonly domains: readonly string[];
  readonly verifiedEmail?: boolean;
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

/**
 * POST /signin/invites. `restored`: an invitation a backup carries (scripts/backup.ts), kept as it
 * was: who invited (an account id here; 0 for someone this instance doesn't have), when, and who
 * used it. Absent: the caller invites now.
 */
interface ServiceInviteBody {
  readonly email: string;
  readonly restored?: {
    readonly invitedBy: number;
    readonly createdAt: number;
    readonly usedBy: number | null;
    readonly usedAt: number | null;
  };
}

/** POST /signin/links: a one-time sign-in link for an existing person, lasting `hours` (1 to 168; a day by default). */
interface ServiceSignInLinkBody {
  readonly login: string;
  readonly hours: number;
}

/** The link, shown once: only its code's hash is kept. */
interface ServiceSignInLink {
  readonly login: string;
  readonly url: string;
  /** ISO 8601. */
  readonly expiresAt: string;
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

/**
 * POST /signin/accounts/:login/identities: a person's identity restored from a backup by a site
 * administrator, as it was linked (scripts/backup.ts). Its times are milliseconds since 1970;
 * absent, it's linked now and never used.
 */
interface ServiceIdentityRestoreBody {
  readonly provider: ServiceProvider;
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly createdAt?: number | undefined;
  readonly lastUsedAt?: number | undefined;
}

/** The identity restored: `linked` (201), or `already` the person's (200). */
interface ServiceIdentityRestored {
  readonly provider: ServiceProvider;
  readonly subject: string;
  readonly status: "linked" | "already";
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
  /** The profile's bio (an organization's description) from the start; "" when absent. */
  readonly bio?: string | undefined;
  /**
   * An organization made with no owner (a site administrator's only: a restore's, whose owners
   * come back after it, scripts/backup.ts); otherwise the creator is its first owner.
   */
  readonly ownerless?: boolean | undefined;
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
  /** Where the client's browser returns: "returning to <host>". */
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  /** When it ends unless used again first: the idle limit, or the grant's own end if sooner. */
  readonly endsAt: number;
}

/** GET /connections. */
interface ServiceConnectionList {
  readonly connections: readonly ServiceConnection[];
}

export type {
  ServiceProvider as Provider,
  ServiceJoinMode as JoinMode,
  ServiceAcceptanceAgent as AcceptanceAgent,
  ServiceAcceptanceAgentBody as AcceptanceAgentBody,
  ServiceSignInInfo as SignInInfo,
  ServicePublicPlan as PublicPlan,
  ServiceSignInError as SignInError,
  ServiceJoinError as JoinError,
  ServiceClaimError as ClaimError,
  ServiceJoinRefusal as JoinRefusal,
  ServiceSignInPolicy as SignInPolicy,
  ServiceSignInPolicyChange as SignInPolicyChange,
  ServiceSignInSettings as SignInSettings,
  ServiceInvite as Invite,
  ServiceInviteBody as InviteBody,
  ServiceSignInLinkBody as SignInLinkBody,
  ServiceIdentityRestoreBody as IdentityRestoreBody,
  ServiceIdentityRestored as IdentityRestored,
  ServiceSignInLink as SignInLink,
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
export { CLAIM_ERRORS, JOIN_ERRORS, JOIN_REFUSALS, SIGNIN_ERRORS };
