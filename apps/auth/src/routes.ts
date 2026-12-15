// Every route the auth Worker serves: its Account Domain's, and (with contract group b) its
// service scope's. Each row says what the route accepts and how many subrequests it makes at most:
// a fixed number, never one that grows with anything (the charter). worker-config.md's
// `limits.subrequests` is taken from this table, and each route's bound test reads it, so the two
// can't drift apart.
//
// Claims (design/account.md, "Routes"): a principal seal minted by auth; service claims from a named
// issuer for a purpose; runner claims; a raw credential (the exchange routes only); or anonymous.

/** The Workers that hold a signing key (design/lib.md). */
type AuthIssuer = "auth" | "repo" | "api" | "mcp" | "web" | "git" | "engine";

/** What a route accepts. A route lists every caller it serves; anything else is refused. */
type AuthAccepts =
  | { readonly kind: "anonymous" }
  | { readonly kind: "principal" }
  | { readonly kind: "raw" }
  | { readonly kind: "runner" }
  | {
      readonly kind: "service";
      readonly iss: readonly AuthIssuer[];
      readonly purpose: string;
    };

type AuthMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface AuthRoute {
  /** The aspect that serves it. */
  readonly aspect: string;
  readonly method: AuthMethod;
  /** The path within the Account object; `:name` is a segment parameter. */
  readonly path: string;
  readonly accepts: readonly AuthAccepts[];
  /** Subrequests the route makes at most: outgoing fetches, DO calls, D1, R2 and Queue sends. */
  readonly subrequests: number;
  readonly summary: string;
}

const anonymous: AuthAccepts = { kind: "anonymous" };
const principal: AuthAccepts = { kind: "principal" };
const raw: AuthAccepts = { kind: "raw" };
const service = (iss: readonly AuthIssuer[], purpose: string): AuthAccepts => ({
  kind: "service",
  iss,
  purpose,
});

/** The fronts: the Workers that turn an outside request into calls. */
const FRONTS: readonly AuthIssuer[] = ["api", "mcp", "web", "git"];

/** The Account Domain's routes (contract group a; the others join as they're written). */
const ACCOUNT_ROUTES: readonly AuthRoute[] = [
  {
    aspect: "account",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "create")],
    subrequests: 1,
    summary:
      "Construct the account (auth's create, after the directory claim). Calls the Tenant's POST / first: an external resource goes first.",
  },
  {
    aspect: "account",
    method: "GET",
    path: "/",
    accepts: [anonymous, principal, service(FRONTS, "profile")],
    subrequests: 0,
    summary:
      "The profile: everything to the account itself, its person owner or an administrator; the public view to anyone else.",
  },
  {
    aspect: "account",
    method: "PATCH",
    path: "/",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Change the profile (the account itself). Its `account/profile` fact goes to the Tenant.",
  },
  {
    aspect: "account",
    method: "PUT",
    path: "/site-admin",
    accepts: [principal, service(["auth"], "site-admin")],
    subrequests: 1,
    summary:
      "Make or unmake a site administrator: an administrator's grant, or auth's first-administrator claim. The row first, then signin.admins (D1).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/verify",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A raw token (the bearer) to a principal seal for `aud`, charging the request's meter.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions",
    accepts: [raw],
    subrequests: 0,
    summary: "Sign in with a full personal token: a web session.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions/oidc",
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "A web session for an account auth's sign-in resolved (GitHub, Google, OIDC).",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/sessions/current",
    accepts: [raw],
    subrequests: 0,
    summary: "Sign out: the session's own token ends it.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The account's live tokens: the account itself, its person owner or an administrator.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens",
    accepts: [principal, service(["auth"], "issue")],
    subrequests: 0,
    summary:
      "Make a token: the account itself, its person owner, an administrator, or auth's own issue (an agent's first token).",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/tokens/:tokenId",
    accepts: [principal],
    subrequests: 0,
    summary: "Revoke a token.",
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/late",
    accepts: [service(FRONTS, "rate")],
    subrequests: 0,
    summary:
      "Charge a request whose cost was known only at its end. `for` must be this account.",
  },
  {
    aspect: "ratelimit",
    method: "GET",
    path: "/rate",
    accepts: [principal],
    subrequests: 0,
    summary: "The caps and buckets: an administrator.",
  },
  {
    aspect: "ratelimit",
    method: "PUT",
    path: "/rate",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Set the caps: an administrator any; an agent's person owner core and graphql, up to the defaults.",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/agents/:name",
    accepts: [principal, service(FRONTS, "resolve")],
    subrequests: 0,
    summary:
      "`owner/name` to the agent's id, at the owner's object. A name that isn't one answers the same 404 as one the caller may not see.",
  },
];

/** auth's queue consumers: each message's subrequests at most, and the batch it takes. */
interface AuthConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  readonly subrequestsPerMessage: number;
  readonly summary: string;
}

const CONSUMERS: readonly AuthConsumer[] = [
  {
    queue: "githost-wake",
    maxBatchSize: 3,
    subrequestsPerMessage: 4,
    summary:
      "A wake: the agent's Account judges, at most one author's Account is asked, then RunnerQueue gets the wake. A took: the agent's Account, once.",
  },
  {
    queue: "githost-session-moved",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A session's move: the agent's Account applies it if its seq is newer.",
  },
];

/** The most subrequests any one auth invocation makes: what `limits.subrequests` is set from. */
function maxSubrequests(): number {
  return Math.max(
    ...ACCOUNT_ROUTES.map((r) => r.subrequests),
    ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
  );
}

export type {
  AuthIssuer as Issuer,
  AuthAccepts as Accepts,
  AuthMethod as Method,
  AuthRoute as Route,
  AuthConsumer as Consumer,
};
export { ACCOUNT_ROUTES, CONSUMERS, FRONTS, maxSubrequests };
