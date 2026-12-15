// The ratelimit aspect's ops (docs/api/rate-limits.md): GitHub's primary limit per account (and per
// token beside it), the secondary limit on content-creating writes, and the caps an owner or a site
// administrator sets. Verify charges in its own synchronous stretch, so a request's authentication
// and its charge are one call to its Account. A request over a limit is refused and not counted.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Rate from "@githost/lib/ratelimit";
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

/** The caps in force, or null for the defaults. */
function capsOf(sql: SqlStorage, accountId: number): Rate.Caps | null {
  const row = RateLimitSql.selectCap(sql, accountId);
  if (row === undefined) return null;
  return {
    core: row.core,
    graphql: row.graphql,
    writesPerMinute: row.writesPerMinute,
    writesPerHour: row.writesPerHour,
  };
}

/** The limit for `resource` under `caps`. The web's isn't capped. */
function limitFor(caps: Rate.Caps | null, resource: Rate.Resource): number {
  if (resource === "web") return LIMITS.web;
  return caps?.[resource] ?? LIMITS[resource];
}

/** A bucket's state at `now`: an expired or missing row is a fresh window, not yet written. */
function readBucket(
  sql: SqlStorage,
  ref: Rate.BucketRef,
  limit: number,
  now: number,
): Rate.Bucket {
  const row = RateLimitSql.selectBucket(sql, ref);
  const live = row !== undefined && row.reset > seconds(now);
  const used = live ? row.used : 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    reset: live ? row.reset : seconds(now) + LIMITS.windowS,
  };
}

function addToBucket(
  sql: SqlStorage,
  ref: Rate.BucketRef,
  bucket: Rate.Bucket,
  cost: number,
): Rate.Bucket {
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

/** The account's three primary buckets at `now`, charging nothing. */
function bucketsOf(
  sql: SqlStorage,
  accountId: number,
  caps: Rate.Caps | null,
  now: number,
): Pick<Rate.State, "core" | "graphql" | "web"> {
  const read = (resource: Rate.Resource): Rate.Bucket =>
    readBucket(
      sql,
      { accountId, bucket: Rate.bucketOf(resource, null) },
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
}

/**
 * Charge a request to the account (and its token's own bucket). Returns the state to report; a
 * refused request (primary or secondary) changes nothing. Synchronous: it runs in verify's own
 * stretch after the hash, so nothing interleaves.
 */
function charge(sql: SqlStorage, params: RateLimitCharge): Rate.State {
  const { accountId, meter, now } = params;
  const caps = capsOf(sql, accountId);
  const buckets = bucketsOf(sql, accountId, caps, now);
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
  if (meter.write) {
    RateLimitSql.pruneWrites(sql, accountId, now - HOUR_MS);
    const minute = RateLimitSql.countWrites(sql, accountId, now - MINUTE_MS);
    const hour = RateLimitSql.countWrites(sql, accountId, now - HOUR_MS);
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
    RateLimitSql.insertWrite(sql, accountId, now);
  }
  if (meter.cost === 0) return state(null, 0);
  const charged = addToBucket(
    sql,
    { accountId, bucket: Rate.bucketOf(meter.resource, null) },
    bucket,
    meter.cost,
  );
  if (params.tokenId !== null) {
    const tokenRef: Rate.BucketRef = {
      accountId,
      bucket: Rate.bucketOf(meter.resource, params.tokenId),
    };
    addToBucket(
      sql,
      tokenRef,
      readBucket(sql, tokenRef, bucket.limit, now),
      meter.cost,
    );
  }
  return state(null, 0, { [meter.resource]: charged });
}

/** A late charge: a conditional request that answered 200. Never refused. */
function chargeLate(
  sql: SqlStorage,
  accountId: number,
  late: Rate.LateCharge,
  now: number,
): void {
  const limit = limitFor(capsOf(sql, accountId), late.resource);
  const refs: Rate.BucketRef[] = [
    { accountId, bucket: Rate.bucketOf(late.resource, null) },
    ...(late.tokenId === null
      ? []
      : [{ accountId, bucket: Rate.bucketOf(late.resource, late.tokenId) }]),
  ];
  for (const ref of refs)
    addToBucket(sql, ref, readBucket(sql, ref, limit, now), late.cost);
}

/** The caps and the buckets, charging nothing. */
function view(sql: SqlStorage, accountId: number, now: number): Rate.View {
  const caps = capsOf(sql, accountId);
  return {
    caps,
    state: {
      ...bucketsOf(sql, accountId, caps, now),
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
 * person owner core and graphql, up to the defaults (403 past that). 422 on a malformed value.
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
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Only a site administrator raises a limit past its default",
      });
  }
  return { caps: parsed };
}

/** Set the caps, or clear them for the defaults. */
function setCaps(
  sql: SqlStorage,
  accountId: number,
  change: Rate.CapsChange,
  now: number,
): Rate.View {
  if (change.caps === null) RateLimitSql.deleteCap(sql, accountId);
  else RateLimitSql.upsertCap(sql, { accountId, ...change.caps });
  return view(sql, accountId, now);
}

export type { RateLimitCharge as Charge };
export { LIMITS, capsOf, charge, chargeLate, parseCapsChange, setCaps, view };
