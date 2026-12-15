// The ratelimit aspect (docs/api/rate-limits.md): an account's primary buckets, its secondary-limit
// writes and its caps, charged by verify in the same object, with no call of its own.
//
// The request-side wire types (Resource, Meter, Bucket, RateState) are what every front puts in
// GitHub's rate-limit headers. Repo's job-token limit uses them too, so they belong in the shared
// library; they're here until it has them (auth-port.md).

/** "web": page views of the web UI, charged once a page, never shown in the API's headers. */
type RateResource = "core" | "graphql" | "web";

/** What a request costs, set by the front before it authenticates. */
interface RateMeter {
  readonly resource: RateResource;
  /** 0 for conditional requests (charged later if they answer 200) and GET /rate_limit. */
  readonly cost: number;
  /** Content-creating: counts toward the secondary limit. */
  readonly write: boolean;
  /** If-None-Match or If-Modified-Since was sent. */
  readonly conditional: boolean;
}

interface RateBucket {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  /** Epoch seconds. */
  readonly reset: number;
}

/** An account's buckets after a charge: what a front reports in its headers. */
interface RateState {
  readonly core: RateBucket;
  readonly graphql: RateBucket;
  readonly web: RateBucket;
  /** The bucket this request was charged to. */
  readonly resource: RateResource;
  readonly refused: "primary" | "secondary" | null;
  /** Seconds to wait (secondary refusals); 0 otherwise. */
  readonly retryAfter: number;
}

/** Caps on an account's limits; a null field is the default. */
interface RateCaps {
  readonly core: number | null;
  readonly graphql: number | null;
  /** Secondary: writes a minute and an hour (site administrators only). */
  readonly writesPerMinute: number | null;
  readonly writesPerHour: number | null;
}

/** POST /rate/late: charge a request whose cost was known only at its end (a conditional that answered 200). */
interface RateLateCharge {
  readonly tokenId: string | null;
  readonly resource: RateResource;
  readonly cost: number;
}

/** PUT /rate: set the caps, or null to return to the defaults. */
interface RateCapsChange {
  readonly caps: RateCaps | null;
}

/** GET /rate and PUT /rate's answer. */
interface RateView {
  readonly caps: RateCaps | null;
  readonly state: RateState;
}

/** A primary bucket's address: "core", "graphql" or "web", or one of those + ":t:" + a token id. */
interface RateBucketRef {
  readonly accountId: number;
  readonly bucket: string;
}

/** A bucket as stored. A type alias so it can type a SQL cursor's rows. */
type RateBucketVal = {
  readonly accountId: number;
  readonly bucket: string;
  /** The window's end, epoch seconds. */
  readonly reset: number;
  readonly used: number;
};

/** An account's caps as stored. */
type RateCapVal = {
  readonly accountId: number;
  readonly core: number | null;
  readonly graphql: number | null;
  readonly writesPerMinute: number | null;
  readonly writesPerHour: number | null;
};

/** The secondary limit's window, as counted. */
type RateWriteCount = {
  readonly count: number;
  /** The oldest write in the window; null when it's empty. */
  readonly first: number | null;
};

/** The account's bucket for `resource`, or that token's own beside it. */
function bucketOf(resource: RateResource, tokenId: string | null): string {
  return tokenId === null ? resource : resource + ":t:" + tokenId;
}

export type {
  RateResource as Resource,
  RateMeter as Meter,
  RateBucket as Bucket,
  RateState as State,
  RateCaps as Caps,
  RateLateCharge as LateCharge,
  RateCapsChange as CapsChange,
  RateView as View,
  RateBucketRef as BucketRef,
  RateBucketVal as BucketVal,
  RateCapVal as CapVal,
  RateWriteCount as WriteCount,
};
export { bucketOf };
