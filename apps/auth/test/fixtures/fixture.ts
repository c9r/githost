// A contract fixture: one request to an auth route and the answer it gets. The callee's tests replay
// each one against a fresh Account (carrier.md, "How a route changes shape across deploys"), and
// every caller's client test decodes the same answers. A later release replays this release's
// fixtures, so a change that would break a caller one deploy behind fails at test time.
//
// Fixtures name their caller, not a credential: the replay mints the seal or token each one stands
// for, against the fixture accounts below, so a fixture never holds a secret or a time.

import type * as Routes from "../../src/routes.ts";

/** The accounts every fixture's world has; the replay creates them first. */
const FIXTURE_ACCOUNTS = {
  /** A person: the account most fixtures call. */
  person: 101,
  /** Another person, who has nothing to do with `person`. */
  stranger: 102,
  /** A site administrator. */
  admin: 103,
  /** An agent `person` owns: id from person's first block. */
  agent: 2 ** 40 + 1,
  /** An organization. */
  org: 104,
} as const;

type FixtureAccount = keyof typeof FIXTURE_ACCOUNTS;

/**
 * Who calls. `seal` is a principal seal for that account (a session, a full token, or a fine-grained
 * token when `token` says so); `raw` is that account's raw token of that kind as the bearer;
 * `service` is service claims from `iss` for `purpose`, acting for `for`.
 */
type FixtureCaller =
  | { readonly kind: "anonymous" }
  | {
      readonly kind: "seal";
      readonly as: FixtureAccount;
      readonly token: "session" | "full" | "fine-grained";
    }
  | {
      readonly kind: "raw";
      readonly as: FixtureAccount;
      readonly token:
        | "personal"
        | "session"
        | "fine-grained"
        | "revoked"
        /** A runner's credential: `r1`'s, registered at `as`. */
        | "runner"
        /** `r1`'s credential, its runner removed. */
        | "runner-removed"
        /** `as`'s real token with its tail changed to the called account's id. */
        | "tail-swapped";
    }
  | {
      readonly kind: "runner";
      /** Runner claims for this runner of `owner`'s. */
      readonly runner: string;
      readonly owner: FixtureAccount;
    }
  | {
      readonly kind: "service";
      readonly iss: Routes.Issuer;
      readonly purpose: string;
      readonly for: FixtureAccount | null;
      /** A front acting on this account's own session seal (then `for` is null). */
      readonly on?: FixtureAccount | undefined;
    };

/** An error answer: lib's HttpError body. */
interface FixtureError {
  readonly type?: string | undefined;
  readonly message: string;
}

/**
 * One request and its answer. `account` is the object called. `match` lists the response body's
 * fields the replay compares exactly; the others (ids, times, token text) are checked for shape only.
 */
interface Fixture<Body, Answer> {
  readonly name: string;
  readonly method: Routes.Method;
  /** The route as the table writes it, `:name` parameters included. */
  readonly route: string;
  /** The path called, parameters filled in. */
  readonly path: string;
  /** The Account object called, or null for a service route. */
  readonly account: FixtureAccount | null;
  readonly caller: FixtureCaller;
  readonly body: Body;
  readonly status: number;
  readonly answer: Answer | FixtureError | null;
  readonly match: readonly string[];
}

/** A raw credential the token kinds a `raw` caller names. */
type FixtureToken = Extract<FixtureCaller, { readonly kind: "raw" }>["token"];

/**
 * A raw credential that travels in a body (POST /service/credentials/verify): this text stands for
 * `as`'s token of that kind, and the replay puts the one it minted in its place.
 */
const fixtureCredential = (as: FixtureAccount, token: FixtureToken): string =>
  "fixture-credential:" + as + ":" + token;

export type {
  FixtureAccount as Account,
  FixtureCaller as Caller,
  FixtureError as Error,
  FixtureToken as Token,
  Fixture,
};
/** As `credential`, but its hash travels (POST /rate/charge's `credential`): SHA-256, hex. */
const fixtureCredentialHash = (
  as: FixtureAccount,
  token: FixtureToken,
): string => "fixture-credential-hash:" + as + ":" + token;

export {
  FIXTURE_ACCOUNTS as ACCOUNTS,
  fixtureCredential as credential,
  fixtureCredentialHash as credentialHash,
};
