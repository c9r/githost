// The shape of a route table row in the repo Worker, shared by its Domains' tables (Tenant, Inbox,
// RunnerQueue, Repo and the service scope). It's auth's shape (apps/auth/src/routes.ts), so a
// reader of either Worker's contract reads one form: what a route accepts, and how many
// subrequests it makes at most, a fixed number and never one that grows with anything (the
// charter). worker-config.md's `limits.subrequests` is taken from these tables.

/** The Workers that hold a signing key (design/lib.md). */
type RepoIssuer = "auth" | "repo" | "api" | "mcp" | "web" | "git" | "engine";

/** What a route accepts. A route lists every caller it serves; anything else is refused. */
type RepoAccepts =
  | { readonly kind: "anonymous" }
  | { readonly kind: "principal" }
  | { readonly kind: "runner" }
  | { readonly kind: "job" }
  | {
      readonly kind: "service";
      readonly iss: readonly RepoIssuer[];
      readonly purpose: string;
    };

type RepoMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RepoRoute {
  /** The aspect that serves it. */
  readonly aspect: string;
  readonly method: RepoMethod;
  /** The path within the object, or the Worker's for a service route; `:name` is a segment parameter. */
  readonly path: string;
  readonly accepts: readonly RepoAccepts[];
  /** Subrequests the route makes at most: outgoing fetches, DO calls, D1, R2, KV, Cache API and Queue sends. */
  readonly subrequests: number;
  readonly summary: string;
}

/** A queue the repo Worker consumes, and what one message costs. */
interface RepoConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  readonly subrequestsPerMessage: number;
  readonly summary: string;
}

const anonymous: RepoAccepts = { kind: "anonymous" };
const principal: RepoAccepts = { kind: "principal" };
const runner: RepoAccepts = { kind: "runner" };
const job: RepoAccepts = { kind: "job" };
const service = (
  iss: readonly RepoIssuer[],
  purpose: string,
): RepoAccepts => ({ kind: "service", iss, purpose });

/** The fronts: the Workers that turn an outside request into calls. */
const FRONTS: readonly RepoIssuer[] = ["api", "mcp", "web", "git"];

export type {
  RepoIssuer as Issuer,
  RepoAccepts as Accepts,
  RepoMethod as Method,
  RepoRoute as Route,
  RepoConsumer as Consumer,
};
export { FRONTS, anonymous, job, principal, runner, service };
