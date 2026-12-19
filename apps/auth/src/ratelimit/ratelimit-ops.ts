// The ratelimit aspect's ops (docs/api/rate-limits.md): GitHub's primary limit per account (and per
// token beside it), the secondary limit on content-creating writes, and the caps an owner or a site
// administrator sets. Verify charges in its own synchronous stretch, so a request's authentication
// and its charge are one call to its Account. A request over a limit is refused and not counted.
import { HttpError } from "@githost/lib/http-error";
import * as Rate from "@githost/lib/ratelimit";
import type * as Account from "../account/account.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import { signService } from "../sign.ts";
import * as RateLimitClient from "./ratelimit-client.ts";
import * as RateLimitMemory from "./ratelimit-memory.ts";
import * as RateLimitSql from "./ratelimit-sql.ts";

/** The defaults: GitHub's, per account per window. */
const LIMITS: {
  readonly core: number;
  readonly graphql: number;
  readonly web: number;
  readonly writesPerMinute: number;
  readonly writesPerHour: number;
  readonly windowS: number;
} = {
  core: 5000,
  graphql: 5000,
  /** Page views of the web UI: far past browsing, so a person never meets it; it binds scrapers. */
  web: 2000,
  /** Secondary: content-creating writes a minute and an hour. */
  writesPerMinute: 80,
  writesPerHour: 500,
  /** The primary window, seconds. */
  windowS: 3600,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

const seconds = (ms: number): number => Math.floor(ms / 1000);

/** The caps in force, or null for the defaults: read from RateCap once a wake, then held. */
function capsOf(
  store: RateLimitMemory.Store,
  accountId: number,
): Rate.Caps | null {
  if (store.rate.caps !== undefined) return store.rate.caps;
  const row = RateLimitSql.selectCap(store.sql, accountId);
  store.rate.caps =
    row === undefined
      ? null
      : {
          core: row.core,
          graphql: row.graphql,
          writesPerMinute: row.writesPerMinute,
          writesPerHour: row.writesPerHour,
        };
  return store.rate.caps;
}

/** The limit for `resource` under `caps`. The web's isn't capped. */
function limitFor(caps: Rate.Caps | null, resource: Rate.Resource): number {
  if (resource === "web") return LIMITS.web;
  return caps?.[resource] ?? LIMITS[resource];
}

/** A bucket's state at `now`: a lapsed or missing window is a fresh one, not yet held. */
function readBucket(
  memory: RateLimitMemory.Memory,
  bucket: string,
  limit: number,
  now: number,
): Rate.Bucket {
  const held = RateLimitMemory.windowOf(memory, bucket);
  const live = held !== undefined && held.reset > seconds(now);
  const used = live ? held.used : 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    reset: live ? held.reset : seconds(now) + LIMITS.windowS,
  };
}

function addToBucket(
  memory: RateLimitMemory.Memory,
  bucketName: string,
  bucket: Rate.Bucket,
  cost: number,
  now: number,
): Rate.Bucket {
  const used = bucket.used + cost;
  RateLimitMemory.setWindow(
    memory,
    bucketName,
    { reset: bucket.reset, used },
    seconds(now),
  );
  return { ...bucket, used, remaining: Math.max(0, bucket.limit - used) };
}

/** The account's three primary buckets at `now`, charging nothing. */
function bucketsOf(
  memory: RateLimitMemory.Memory,
  caps: Rate.Caps | null,
  now: number,
): Pick<Rate.State, "core" | "graphql" | "web"> {
  const read = (resource: Rate.Resource): Rate.Bucket =>
    readBucket(
      memory,
      Rate.bucketOf(resource, null),
      limitFor(caps, resource),
      now,
    );
  return { core: read("core"), graphql: read("graphql"), web: read("web") };
}

/** What to charge: the request's meter, and the token it came with (null: a session). */
interface RateLimitCharge {
  readonly accountId: number;
  readonly meter: Rate.Meter;
  readonly tokenId: string | null;
  readonly now: number;
  /**
   * An agent's request, charged to its lease on its owner's shared bucket as well (chargeShared
   * renews the lease first). False for anyone else, and for an agent whose owner couldn't be asked.
   */
  readonly shared?: boolean | undefined;
}

/**
 * Charge a request to the account (and its token's own bucket). Returns the state to report; a
 * refused request (primary or secondary) changes nothing. Synchronous, and in memory: it reads and
 * writes no rows (once a wake, the caps' one row).
 */
function charge(
  store: RateLimitMemory.Store,
  params: RateLimitCharge,
): Rate.State {
  const { accountId, meter, now } = params;
  const memory = store.rate;
  const caps = capsOf(store, accountId);
  const buckets = bucketsOf(memory, caps, now);
  const bucket = buckets[meter.resource];
  const state = (
    refused: Rate.State["refused"],
    retryAfter: number,
    charged: Partial<Pick<Rate.State, "core" | "graphql" | "web">> = {},
  ): Rate.State => ({
    ...buckets,
    ...charged,
    resource: meter.resource,
    refused,
    retryAfter,
  });
  // A conditional request (free unless it answers 200) is still refused once nothing remains;
  // GET /rate_limit (free, not conditional) never is.
  if (
    meter.conditional
      ? bucket.remaining <= 0
      : bucket.used + meter.cost > bucket.limit
  )
    return state("primary", Math.max(1, bucket.reset - seconds(now)));
  const leased = params.shared === true && meter.resource !== "web";
  const lease = leased ? memory.leases.get(meter.resource) : undefined;
  if (leased) {
    const live = lease !== undefined && lease.reset > seconds(now);
    const left = live ? lease.granted - lease.used : 0;
    if (meter.conditional ? left <= 0 : meter.cost > left)
      // The owner's shared bucket, in this resource's place: what the headers report.
      return state(
        "owner",
        Math.max(1, (live ? lease.reset : seconds(now) + 60) - seconds(now)),
        {
          [meter.resource]: {
            limit: lease?.ownerLimit ?? 0,
            used: lease?.ownerLimit ?? 0,
            remaining: 0,
            reset: live ? lease.reset : seconds(now) + 60,
          },
        },
      );
  }
  if (meter.write) {
    RateLimitMemory.pruneWrites(memory, now - HOUR_MS);
    const minute = RateLimitMemory.countWrites(memory, now - MINUTE_MS);
    const hour = RateLimitMemory.countWrites(memory, now - HOUR_MS);
    const perMinute = caps?.writesPerMinute ?? LIMITS.writesPerMinute;
    const perHour = caps?.writesPerHour ?? LIMITS.writesPerHour;
    const over =
      minute.count >= perMinute
        ? (minute.first ?? now) + MINUTE_MS
        : hour.count >= perHour
          ? (hour.first ?? now) + HOUR_MS
          : null;
    if (over !== null)
      return state("secondary", Math.max(1, Math.ceil((over - now) / 1000)));
    RateLimitMemory.addWrite(memory, now);
  }
  if (meter.cost === 0) return state(null, 0);
  if (lease !== undefined && meter.resource !== "web")
    memory.leases.set(meter.resource, {
      ...lease,
      used: lease.used + meter.cost,
    });
  const charged = addToBucket(
    memory,
    Rate.bucketOf(meter.resource, null),
    bucket,
    meter.cost,
    now,
  );
  if (params.tokenId !== null) {
    const tokenBucket = Rate.bucketOf(meter.resource, params.tokenId);
    addToBucket(
      memory,
      tokenBucket,
      readBucket(memory, tokenBucket, bucket.limit, now),
      meter.cost,
      now,
    );
  }
  return state(null, 0, { [meter.resource]: charged });
}

/** A late charge: a conditional request that answered 200. Never refused. */
function chargeLate(
  store: RateLimitMemory.Store,
  accountId: number,
  late: Rate.LateCharge,
  now: number,
): void {
  const memory = store.rate;
  const limit = limitFor(capsOf(store, accountId), late.resource);
  const names: string[] = [
    Rate.bucketOf(late.resource, null),
    ...(late.tokenId === null
      ? []
      : [Rate.bucketOf(late.resource, late.tokenId)]),
  ];
  for (const name of names)
    addToBucket(
      memory,
      name,
      readBucket(memory, name, limit, now),
      late.cost,
      now,
    );
  // An agent's lease pays for it too (never refused: the request was served). A lease spent past
  // what it was granted is asked for again on the next request.
  if (late.resource !== "web") {
    const lease = memory.leases.get(late.resource);
    if (lease !== undefined && lease.reset > seconds(now))
      memory.leases.set(late.resource, {
        ...lease,
        used: lease.used + late.cost,
      });
  }
}

// ---- the owner's shared bucket ----
//
// Each agent has its own 5,000 an hour, and every agent of one owner also draws from one bucket the
// owner's Account keeps: `requests` an hour (CapsOps, 100,000 by default, which a site administrator
// raises for one account). Twenty times a person's 5,000, sized from githost.ai's busiest hour: about
// 55 agents of one owner at work, and 2,196 requests to api and git from everyone together, so even
// if all of them were one owner's, that hour is about 2% of it (platform's notebook api.md has the
// figures). An agent made by another agent has the same owner, so it draws from the same bucket.
//
// An agent doesn't ask its owner's Account on every request, which would send all of an owner's
// agents through one object: it leases requests ahead and spends them itself. Its lease lasts the
// owner's window. Spent, it asks again, and gets more while the owner's bucket has room; once
// that's empty, what it holds it may still spend, and nothing more.
//
// A lease is memory, lost with the agent's object a few idle seconds after a request, while the
// owner's bucket goes on counting it. So an agent asks for what it has used since it woke, not a
// fixed block: one that asks for something every half minute loses nothing, and a busy one is at
// LEASE a time after a few calls. At a fixed 200, 75 idle agents' long-polls emptied a bucket of
// 100,000 in minutes with a few thousand requests (githost.ai, Dec 18).

/** The most an agent leases from its owner's bucket at a time. */
const LEASE = 200;

/** How often one request asks for a lease again, when others of the agent's spent it meanwhile. */
const LEASE_TRIES = 4;

/** How long an agent waits to ask again after its owner's bucket had nothing for it, seconds. */
const EMPTY_WAIT_S = 60;

/** The owner's bucket for `resource`, as the owner's Account stores it beside its own. */
const ownerBucketOf = (resource: "core" | "graphql"): string =>
  "owner:" + resource;

/** The owner's answer to a lease: what it grants, and its bucket after. */
type RateLease = RateLimitClient.LeaseAnswer;

/**
 * At the owner's Account: lease up to `want` of `resource` from the bucket all its agents share,
 * whatever it has left of it. Never more than remains; nothing once it's empty.
 */
function grantLease(
  memory: RateLimitMemory.Memory,
  resource: "core" | "graphql",
  want: number,
  limit: number,
  now: number,
): RateLease {
  const name = ownerBucketOf(resource);
  const bucket = readBucket(memory, name, limit, now);
  const granted = Math.max(0, Math.min(want, bucket.remaining));
  const after =
    granted === 0 ? bucket : addToBucket(memory, name, bucket, granted, now);
  return { granted, limit, used: after.used, reset: after.reset };
}

/** Does the agent need a lease to charge `meter`: none live, or too little left of it? */
function leaseNeeded(
  memory: RateLimitMemory.Memory,
  meter: Rate.Meter,
  now: number,
): boolean {
  if (meter.resource === "web") return false;
  const lease = memory.leases.get(meter.resource);
  if (lease === undefined || lease.reset <= seconds(now)) return true;
  const left = lease.granted - lease.used;
  // Its owner's bucket was empty when it last asked: it waits EMPTY_WAIT_S before asking again.
  if (
    left <= 0 &&
    lease.ownerUsed >= lease.ownerLimit &&
    seconds(now) < lease.askedAt + EMPTY_WAIT_S
  )
    return false;
  return meter.conditional ? left <= 0 : meter.cost > left;
}

/** What to ask the owner for: this request, and as much again as was used since the agent woke. */
function leaseWant(
  memory: RateLimitMemory.Memory,
  resource: "core" | "graphql",
  cost: number,
  now: number,
): number {
  const lease = memory.leases.get(resource);
  const used =
    lease !== undefined && lease.reset > seconds(now) ? lease.used : 0;
  // A conditional request costs nothing yet, but is charged if it answers 200.
  return Math.min(LEASE, Math.max(1, used + cost));
}

/**
 * Keep what the owner granted: added to a lease in the same window of the owner's, or a new one. A
 * lease the owner had nothing more for keeps what it holds: the agent spends that, and no more.
 */
function keepLease(
  memory: RateLimitMemory.Memory,
  resource: "core" | "graphql",
  got: RateLease,
  now: number,
): void {
  const before = memory.leases.get(resource);
  const same =
    before !== undefined &&
    before.reset > seconds(now) &&
    before.reset === got.reset;
  memory.leases.set(resource, {
    reset: got.reset,
    granted: (same ? before.granted : 0) + got.granted,
    used: same ? before.used : 0,
    ownerLimit: got.limit,
    ownerUsed: got.used,
    askedAt: seconds(now),
  });
}

/** The caps and the buckets, charging nothing. */
function view(
  store: RateLimitMemory.Store,
  accountId: number,
  now: number,
): Rate.View {
  const caps = capsOf(store, accountId);
  return {
    caps,
    state: {
      ...bucketsOf(store.rate, caps, now),
      resource: "core",
      refused: null,
      retryAfter: 0,
    },
  };
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function isCap(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

/**
 * A caps change, checked for who sets it: a site administrator any field, at any value; an agent's
 * person owner core and graphql, up to the defaults. 422 past that, and on a malformed value.
 */
function parseCapsChange(body: unknown, admin: boolean): Rate.CapsChange {
  if (typeof body !== "object" || body === null || !("caps" in body))
    throw invalid("Expected {caps}");
  const { caps } = body;
  if (caps === null) return { caps: null };
  if (typeof caps !== "object")
    throw invalid("caps: an object, or null for the defaults");
  const field = (name: keyof Rate.Caps): number | null => {
    const value: unknown = Reflect.get(caps, name) ?? null;
    if (!isCap(value)) throw invalid("caps." + name + ": a positive integer");
    return value;
  };
  const parsed: Rate.Caps = {
    core: field("core"),
    graphql: field("graphql"),
    writesPerMinute: field("writesPerMinute"),
    writesPerHour: field("writesPerHour"),
  };
  if (!admin) {
    if (parsed.writesPerMinute !== null || parsed.writesPerHour !== null)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Only a site administrator sets the secondary limit",
      });
    if (
      (parsed.core ?? 0) > LIMITS.core ||
      (parsed.graphql ?? 0) > LIMITS.graphql
    )
      throw invalid(
        "Only a site administrator raises a limit past its default",
      );
  }
  return { caps: parsed };
}

/** Set the caps, or clear them for the defaults. */
function setCaps(
  store: RateLimitMemory.Store,
  accountId: number,
  change: Rate.CapsChange,
  now: number,
): Rate.View {
  if (change.caps === null) RateLimitSql.deleteCap(store.sql, accountId);
  else RateLimitSql.upsertCap(store.sql, { accountId, ...change.caps });
  store.rate.caps = change.caps;
  return view(store, accountId, now);
}

/** Ask the owner's Account for a lease of `want` and keep it; false when it couldn't be asked. */
async function renewLease(
  context: Account.Context,
  rid: string,
  ownerId: number,
  resource: "core" | "graphql",
  want: number,
  now: number,
): Promise<boolean> {
  const { entity, env, rate } = context;
  try {
    const got = await RateLimitClient.leaseRate(
      {
        AccountDomain: env.AccountDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "lease",
          aud: ["auth"],
          acting: { for: entity.accountId },
          rid,
        }),
      },
      { accountId: ownerId },
      { resource, want },
    );
    keepLease(rate, resource, got, now);
    return true;
  } catch (error) {
    // The agent's own bucket still bounds it: an owner's Account that can't answer doesn't stop
    // every one of its agents.
    console.error("rate: an owner's lease couldn't be asked", ownerId, error);
    return false;
  }
}

/**
 * Charge a request as `charge` does, and an agent's to its lease on its owner's shared bucket too:
 * renewed from the owner's Account first when it's spent, and again if other requests of the agent's
 * spent it meanwhile, so a lease run out while the owner has room isn't a refusal.
 */
async function chargeShared(
  context: Account.Context,
  rid: string,
  params: RateLimitCharge,
): Promise<Rate.State> {
  const { entity, rate } = context;
  const { meter, now } = params;
  const ownerId = entity.type === "Bot" ? entity.ownerId : null;
  const resource = meter.resource;
  if (ownerId === null || resource === "web")
    return charge(context, { ...params, shared: false });
  for (let attempt = 1; ; attempt++) {
    let shared = true;
    if (leaseNeeded(rate, meter, now))
      shared = await renewLease(
        context,
        rid,
        ownerId,
        resource,
        leaseWant(rate, resource, meter.cost, now),
        now,
      );
    const state = charge(context, { ...params, shared });
    if (
      state.refused !== "owner" ||
      attempt >= LEASE_TRIES ||
      !leaseNeeded(rate, meter, now)
    )
      return state;
  }
}

/** POST /rate/lease at the owner's Account: `want` of the owner's shared `resource` bucket. */
function lease(
  context: Account.Context,
  resource: "core" | "graphql",
  want: number,
  now: number,
): RateLease {
  return grantLease(
    context.rate,
    resource,
    Math.min(want, LEASE),
    CapsOps.capOf(context, "requests"),
    now,
  );
}

export type { RateLimitCharge as Charge, RateLease as Lease };
export {
  LEASE,
  LIMITS,
  capsOf,
  charge,
  chargeLate,
  chargeShared,
  lease,
  parseCapsChange,
  setCaps,
  view,
};
