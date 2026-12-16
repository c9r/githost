// The caps aspect's types: the fixed caps on what one account makes, whatever its plan, and a site
// administrator's raises of them for one account (docs/using/limits.md). Each cap is checked where
// what it counts lives: organizations by auth's directory claim, agents, tokens and runners in this
// Account, repositories at the account's Tenant (`account/caps` on the stream), and the requests an
// owner's agents share by the owner's Account, which leases them to each agent (ratelimit-ops.ts).

/** The caps, by name. */
type CapName =
  | "organizations"
  | "agents"
  | "tokens"
  | "runners"
  | "repositories"
  | "requests";

const CAP_NAMES: readonly CapName[] = [
  "organizations",
  "agents",
  "tokens",
  "runners",
  "repositories",
  "requests",
];

/** Each cap until an administrator raises it. Repositories' is the Tenant's MAX_REPOSITORIES. */
const DEFAULTS: Readonly<Record<CapName, number>> = {
  organizations: 10,
  agents: 500,
  tokens: 500,
  runners: 100,
  repositories: 1_000,
  /**
   * API requests an hour that all of an owner's agents share, core and graphql each, beside each
   * agent's own 5,000: twenty times a person's (ratelimit-ops.ts says why).
   */
  requests: 100_000,
};

/**
 * The most an administrator may raise each to: what the lists that show them (one page each, for
 * tokens and runners) and the Tenant's counts are built to hold.
 */
const CEILINGS: Readonly<Record<CapName, number>> = {
  organizations: 1_000,
  agents: 10_000,
  tokens: 5_000,
  runners: 1_000,
  repositories: 100_000,
  requests: 10_000_000,
};

/** A change to one cap: who, why and when; `cap` null set it back to the default. */
interface CapChange {
  readonly name: CapName;
  readonly cap: number | null;
  readonly byId: number;
  readonly byLogin: string;
  readonly reason: string | null;
  readonly at: number;
}

/** One cap as it stands: in force, the default, and the change that set it (null: never changed). */
interface CapEntry {
  readonly cap: number;
  readonly default: number;
  readonly changed: CapChange | null;
}

/** GET /caps: every cap, and the latest changes, newest first (at most MAX_CHANGES). */
interface CapsView {
  readonly caps: Readonly<Record<CapName, CapEntry>>;
  readonly changes: readonly CapChange[];
}

/** PUT /caps's body: each cap given is set (null: back to the default); `reason` goes with each. */
interface CapsSet {
  readonly caps: Partial<Readonly<Record<CapName, number | null>>>;
  readonly reason: string | null;
}

/** The changes GET /caps lists. */
const MAX_CHANGES = 50;

/** The longest reason kept. */
const MAX_REASON = 500;

const isCapName = (v: string): v is CapName =>
  (CAP_NAMES as readonly string[]).includes(v);

export type {
  CapName as Name,
  CapChange as Change,
  CapEntry as Entry,
  CapsView as View,
  CapsSet as Set,
};
export { CAP_NAMES, CEILINGS, DEFAULTS, MAX_CHANGES, MAX_REASON, isCapName };
