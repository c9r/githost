// What following a flight may cost one request, fixed whatever the repository (clone-via-r2.md).
//
// A clone's pack goes to R2 as a flight's parts, and RepoService's /git/fetch follows the build:
// the head, one streamed follow call (reopened on a cut), and one R2 GET a part. Two platform limits
// bound it, and both are counted here so neither grows with the pack:
// - subrequests: every service-binding call, DO call and R2 call of the request;
// - Worker invocations: "a single request has a maximum of 32 Worker invocations, and each call to a
//   Service binding counts towards this limit" (Cloudflare, Service bindings, Limits).
// Pure, so the repo's plan, its route table and the tests read the same numbers.

/** Most parts a flight has: the 40th takes what's left, whatever its size. */
export const PARTS_MAX = 40;

/** Part 0's bytes, small so a pack's first bytes leave early: flight.rs PART0. */
export const PART0_BYTES = 2 ** 20;

/** Parts planned at a flight's size; past them each doubles: flight.rs PARTS_PLANNED. */
export const PARTS_PLANNED = 32;

/**
 * A part has no size limit of its own: one larger than a request's body (PIECE_BYTES) is stored as
 * an R2 multipart upload of PIECE_BYTES pieces, still one object, so a follower or a concat reads
 * it with one GET whatever its size, and every count here stays fixed. R2's 10,000 pieces of 64 MiB
 * put a part's ceiling at 625 GiB; what binds first is the follow's time (FOLLOW_CAP_MS of waiting on
 * the build, its `follow` grant as long) and the engine's disk, which holds the flight's file (flight.rs, Alone(Disk) past it).
 */
export const PIECE_BYTES = 64 * 2 ** 20;

/** The head's call: once, and retried twice when cut before git has a byte. */
export const HEAD_CALLS = 3;

/** The follow's stream: opened once, and reopened from the next unseen part at most 4 times. */
export const FOLLOW_OPENS = 5;

/** R2 HEADs looking for a part once the follow can't be reopened, before the band-3 error. */
export const PART_LOOKS = 8;

/**
 * How long one follow may wait on its build, summed over its waits (follow.ts `take`), never its
 * relay: then the band-3 error. Its `follow` grant lives as long (grants.ts), so a reopen late in a
 * long build is still let in (program cover-flight.md, "A follow past ten minutes").
 */
export const FOLLOW_CAP_MS = 60 * 60_000;

/**
 * How long a follow waits on a build that has said nothing new (no `progress` of any kind, no part
 * stored): then the band-3 error. Above WAIT_CAP (the gate's 120 s), whose admission says nothing
 * until it's admitted; a fill says its bytes as they arrive (flight.rs `Filling`).
 */
export const FOLLOW_STALL_MS = 150_000;

/** How long a reader holds a flight's room at most, from its head (engine-reader.ts FlightHolds). */
export const FLIGHT_HOLD_MS = 10 * 60_000;

/**
 * Subrequests the follow makes, in all: the head's calls, the follow's opens, a GET a part and the
 * last looks. RepoService's /git/fetch adds its own (the directory and the plan) beside it.
 */
export const FOLLOW_SUBREQUESTS =
  HEAD_CALLS + FOLLOW_OPENS + PARTS_MAX + PART_LOOKS;

/**
 * Subrequests a cover's follow can make before its pack's first byte (RepoService's coverFollowed,
 * `once`): its opens, its R2 looks once the engine forgets the flight, part 0's GET and the part
 * fetched ahead of it. A follow that ends there is planned again, and the clone's pack is the
 * plan's (FOLLOW_SUBREQUESTS at most), so the two together stay fixed.
 */
export const COVER_UNFOLLOWED = FOLLOW_OPENS + PART_LOOKS + 2;

/**
 * Worker invocations the follow starts, counting each call as two (RepoService's EngineDomain stub,
 * then the DO's own Worker), as if a Durable Object call counted as an invocation too, which the
 * docs don't say either way. R2 calls start none.
 */
export const FOLLOW_INVOCATIONS = 2 * (HEAD_CALLS + FOLLOW_OPENS);

/** The platform's cap on Worker invocations in one request. */
export const INVOCATIONS_MAX = 32;
