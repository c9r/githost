// The ratelimit aspect's ops (docs/api/rate-limits.md): GitHub's primary limit per account (and per
// token beside it), the secondary limit on content-creating writes, and the caps an owner or a site
// administrator sets. Charged in verify's own transaction, so a request's authentication and its
// charge are one call to its account's object. A request over a limit is refused and not counted.

import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  Bucket,
  Caps,
  Limits,
  Meter,
  RateState,
  Resource,
} from "../accounts/ratelimit";
import { limitsOf, validCaps } from "../accounts/ratelimit";
import type * as Account from "../account/account";
import { HttpError } from "../util/http-error";
import * as RateLimit from "./ratelimit";
import * as RateLimitSql from "./ratelimit-sql";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

const seconds = (ms: number): number => Math.floor(ms / 1000);

/** The caps in force for the account, in the shared shape; null: the defaults. */
function capsOf(sql: SqlStorage, accountId: number): Caps | null {
  const row = RateLimitSql.selectCap(sql, accountId);
  if (row === undefined) return null;
  const caps: {
    core?: number;
    graphql?: number;
    writes_per_minute?: number;
    writes_per_hour?: number;
  } = {};
  if (row.core !== null) caps.core = row.core;
  if (row.graphql !== null) caps.graphql = row.graphql;
  if (row.writesPerMinute !== null)
    caps.writes_per_minute = row.writesPerMinute;
  if (row.writesPerHour !== null) caps.writes_per_hour = row.writesPerHour;
  return caps;
}

/** A bucket's state at `now`: an expired or missing row is a fresh window, not yet written. */
function readBucket(
  sql: SqlStorage,
  ref: RateLimit.BucketRef,
  limit: number,
  now: number,
  windowS: number,
): Bucket {
  const row = RateLimitSql.selectBucket(sql, ref);
  const live = row !== undefined && row.reset > seconds(now);
  const used = live ? row.used : 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    reset: live ? row.reset : seconds(now) + windowS,
  };
}

function addToBucket(
  sql: SqlStorage,
  ref: RateLimit.BucketRef,
  bucket: Bucket,
  cost: number,
): Bucket {
  const row = RateLimitSql.upsertBucket(sql, {
    accountId: ref.accountId,
    bucket: ref.bucket,
    reset: bucket.reset,
    used: bucket.used + cost,
  });
  return {
    ...bucket,
    used: row.used,
    remaining: Math.max(0, bucket.limit - row.used),
  };
}

/** The limit for `resource` under `caps`. */
function limitFor(
  limits: Limits,
  caps: Caps | null,
  resource: Resource,
): number {
  const capped = resource === "web" ? undefined : caps?.[resource];
  return capped ?? limits[resource];
}

/** What to charge: the request's meter, and the token it came with (null: a session). */
interface RateLimitCharge {
  readonly meter: Meter;
  readonly tokenId: string | null;
  readonly now: number;
}

/**
 * Charge a request to the account (and its token's own bucket). Returns the state to report; a
 * refused request (primary or secondary) changes nothing. Runs inside the caller's transaction.
 */
function charge(
  access: Account.ContextAccess,
  params: RateLimitCharge,
): RateState {
  const { sql, env, entity } = access.context;
  const { meter, now } = params;
  const limits = limitsOf(env);
  const caps = capsOf(sql, entity.accountId);
  const ref = (resource: Resource): RateLimit.BucketRef => ({
    accountId: entity.accountId,
    bucket: RateLimit.bucketOf(resource, null),
  });
  const state: RateState = {
    core: readBucket(
      sql,
      ref("core"),
      limitFor(limits, caps, "core"),
      now,
      limits.windowS,
    ),
    graphql: readBucket(
      sql,
      ref("graphql"),
      limitFor(limits, caps, "graphql"),
      now,
      limits.windowS,
    ),
    web: readBucket(
      sql,
      ref("web"),
      limitFor(limits, caps, "web"),
      now,
      limits.windowS,
    ),
    resource: meter.resource,
    refused: undefined,
    retryAfter: 0,
  };
  const bucket = state[meter.resource];
  // A conditional request (free unless it answers 200) is still refused once nothing remains;
  // GET /rate_limit (free, not conditional) never is.
  if (
    meter.conditional
      ? bucket.remaining <= 0
      : bucket.used + meter.cost > bucket.limit
  ) {
    state.refused = "primary";
    state.retryAfter = Math.max(1, bucket.reset - seconds(now));
    return state;
  }
  if (meter.write) {
    RateLimitSql.pruneWrites(sql, entity.accountId, now - HOUR_MS);
    const minute = RateLimitSql.countWrites(
      sql,
      entity.accountId,
      now - MINUTE_MS,
    );
    const hour = RateLimitSql.countWrites(sql, entity.accountId, now - HOUR_MS);
    const perMinute = caps?.writes_per_minute ?? limits.minute;
    const perHour = caps?.writes_per_hour ?? limits.hour;
    const over =
      minute.count >= perMinute
        ? (minute.first ?? now) + MINUTE_MS
        : hour.count >= perHour
          ? (hour.first ?? now) + HOUR_MS
          : null;
    if (over !== null) {
      state.refused = "secondary";
      state.retryAfter = Math.max(1, Math.ceil((over - now) / 1000));
      return state;
    }
    RateLimitSql.insertWrite(sql, entity.accountId, now);
  }
  if (meter.cost > 0) {
    state[meter.resource] = addToBucket(
      sql,
      ref(meter.resource),
      bucket,
      meter.cost,
    );
    if (params.tokenId !== null) {
      const tokenRef: RateLimit.BucketRef = {
        accountId: entity.accountId,
        bucket: RateLimit.bucketOf(meter.resource, params.tokenId),
      };
      addToBucket(
        sql,
        tokenRef,
        readBucket(sql, tokenRef, bucket.limit, now, limits.windowS),
        meter.cost,
      );
    }
  }
  return state;
}

/** A late charge: a conditional request that answered 200. Never refused. */
interface RateLimitLateCharge {
  readonly resource: Resource;
  readonly cost: number;
  readonly tokenId: string | null;
  readonly now: number;
}

function chargeLate(
  access: Account.ContextAccess,
  params: RateLimitLateCharge,
): void {
  const { sql, env, entity } = access.context;
  const limits = limitsOf(env);
  const limit = limitFor(
    limits,
    capsOf(sql, entity.accountId),
    params.resource,
  );
  const refs: RateLimit.BucketRef[] = [
    {
      accountId: entity.accountId,
      bucket: RateLimit.bucketOf(params.resource, null),
    },
  ];
  if (params.tokenId !== null)
    refs.push({
      accountId: entity.accountId,
      bucket: RateLimit.bucketOf(params.resource, params.tokenId),
    });
  for (const ref of refs)
    addToBucket(
      sql,
      ref,
      readBucket(sql, ref, limit, params.now, limits.windowS),
      params.cost,
    );
}

/** The account's primary buckets without charging anything. */
interface RateLimitPeek {
  readonly core: Bucket;
  readonly graphql: Bucket;
  readonly caps: Caps | null;
}

function peek(access: Account.ContextAccess, now: number): RateLimitPeek {
  const { sql, env, entity } = access.context;
  const limits = limitsOf(env);
  const caps = capsOf(sql, entity.accountId);
  const bucket = (resource: "core" | "graphql"): Bucket =>
    readBucket(
      sql,
      { accountId: entity.accountId, bucket: resource },
      limitFor(limits, caps, resource),
      now,
      limits.windowS,
    );
  return { core: bucket("core"), graphql: bucket("graphql"), caps };
}

/**
 * Set or clear the caps. `admin`: a site administrator, who may raise past the defaults and set the
 * secondary limit's; an agent's owner sets core and graphql up to the defaults. 422 on a bad value.
 */
function setCaps(
  access: Account.ContextAccess,
  value: unknown,
  admin: boolean,
): Caps | null {
  const { sql, env, entity } = access.context;
  const caps = validCaps(value, limitsOf(env), admin);
  if (typeof caps === "string")
    throw new HttpError({ status: 422, type: "invalid", message: caps });
  if (caps === null) {
    RateLimitSql.deleteCap(sql, entity.accountId);
    return null;
  }
  RateLimitSql.upsertCap(sql, {
    accountId: entity.accountId,
    core: caps.core ?? null,
    graphql: caps.graphql ?? null,
    writesPerMinute: caps.writes_per_minute ?? null,
    writesPerHour: caps.writes_per_hour ?? null,
  });
  return caps;
}

export type {
  RateLimitCharge as Charge,
  RateLimitLateCharge as LateCharge,
  RateLimitPeek as Peek,
};
export { charge, chargeLate, peek, setCaps, capsOf };
