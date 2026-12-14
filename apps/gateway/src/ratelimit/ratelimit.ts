// The ratelimit aspect's types (docs/api/rate-limits.md). The request-side shapes (Meter, Bucket,
// RateState, Limits) are shared with the Repo's job-token limit and stay in accounts/ratelimit.ts;
// this aspect stores an account's own buckets, secondary-limit writes and caps.

import type { Resource } from "../accounts/ratelimit";

/** A primary bucket's address: "core", "graphql" or "web", or one of those + ":t:" + a token id. */
interface RateBucketRef {
  readonly accountId: number;
  readonly bucket: string;
}

/** A bucket as stored. A type alias (not an interface extending the Ref) so it can type a SQL cursor's rows. */
type RateBucketVal = {
  readonly accountId: number;
  readonly bucket: string;
  /** The window's end, epoch seconds. */
  readonly reset: number;
  readonly used: number;
};

/** An account's caps; null fields mean the defaults. */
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
function bucketOf(resource: Resource, tokenId: string | null): string {
  return tokenId === null ? resource : resource + ":t:" + tokenId;
}

export type {
  RateBucketRef as BucketRef,
  RateBucketVal as BucketVal,
  RateCapVal as CapVal,
  RateWriteCount as WriteCount,
};
export { bucketOf };
