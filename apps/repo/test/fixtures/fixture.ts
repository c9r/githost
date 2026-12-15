// A contract fixture: one request to a repo route and the answer it gets (auth's form,
// apps/auth/test/fixtures/fixture.ts). The callee's tests replay each one against a fresh world,
// and every caller's client test decodes the same answers. A later release replays this release's
// fixtures, so a change that would break a caller one deploy behind fails at test time.
//
// Fixtures name their caller, not a credential: the replay mints the claims each one stands for,
// so a fixture never holds a secret or a time.

import type { IssuerName } from "@githost/lib/claims";
import type { Method } from "@githost/lib/route-table";

/** The accounts every fixture's world has; the replay creates them first. */
const FIXTURE_ACCOUNTS = {
  /** A person, who owns a personal Tenant and repositories. */
  person: 101,
  /** Another person, with nothing to do with `person`. */
  stranger: 102,
  /** An organization, owned by `person`. */
  org: 104,
  /** A member of `org`. */
  member: 105,
  /** An organization `person` is creating: its Tenant isn't constructed yet. */
  newOrg: 106,
  /** An agent `person` owns: it lives in person's Tenant. */
  agent: 2 ** 40 + 1,
  /** An agent `org` owns: it lives in org's Tenant. */
  orgAgent: 2 ** 40 + 2,
} as const;

/** The repositories: `personRepo` in person's Tenant, `orgRepo` (private) in org's. */
const FIXTURE_REPOS = {
  personRepo: 501,
  orgRepo: 502,
} as const;

type FixtureAccount = keyof typeof FIXTURE_ACCOUNTS;

/** Who calls: anonymous, a principal seal for an account, a runner seal, or service claims from an issuer. */
type FixtureCaller =
  | { readonly kind: "anonymous" }
  | { readonly kind: "seal"; readonly as: FixtureAccount }
  /** The runner seal auth's runner verify mints: the runner, and the account on its row. */
  | {
      readonly kind: "runner";
      readonly runner: string;
      readonly owner: FixtureAccount;
    }
  | {
      readonly kind: "service";
      readonly iss: IssuerName;
      readonly purpose: string;
      readonly for: FixtureAccount | null;
      /** The claim acts on `for`'s own principal seal rather than for its id (auth's session reads). */
      readonly on?: boolean | undefined;
    };

/** An error answer: lib's HttpError body. */
interface FixtureError {
  readonly type?: string | undefined;
  readonly message: string;
}

/**
 * One request and its answer. `object` is the class and the object called (null for a service
 * route). `match` lists the answer's fields the replay compares exactly; the others are checked
 * for shape only.
 */
interface Fixture<Body, Answer> {
  readonly name: string;
  readonly method: Method;
  /** The route as its table writes it, `:name` parameters included. */
  readonly route: string;
  /** The path called, parameters and query filled in. */
  readonly path: string;
  readonly object: {
    readonly class: string;
    readonly name: string;
  } | null;
  readonly caller: FixtureCaller;
  readonly body: Body;
  readonly status: number;
  readonly answer: Answer | FixtureError | null;
  readonly match: readonly string[];
}

export type {
  FixtureAccount as Account,
  FixtureCaller as Caller,
  FixtureError as Error,
  Fixture,
};
export { FIXTURE_ACCOUNTS as ACCOUNTS, FIXTURE_REPOS as REPOS };
