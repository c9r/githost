// An agent's creator path: the creator chain as one sortable string, so a subtree is one range of
// an index (MECHANISMS.md §1's listing row, §2's collaborator rows). Each segment is 16 lowercase hex
// digits of an account id, fixed width, so string order is chain order: the owner first, then the
// owner's agents from the root down, then the agent itself. Siblings sort by id, the order they
// were made in. Its depth is capped by the chain an agent can be made at (MAX_CLAIMS_CHAIN), so no
// path is ever cut short.
import { MAX_CLAIMS_CHAIN } from "./claims.ts";

/** The characters of one segment. */
const SEGMENT = 16;

/** Most agents above one, so most segments past the owner's: an agent is made at most this deep. */
const MAX_PATH_DEPTH = MAX_CLAIMS_CHAIN;

/** Sorts after every hex digit: the end of a subtree's range. */
const RANGE_END = "g";

/** One account id's segment. */
function segment(accountId: number): string {
  return accountId.toString(16).padStart(SEGMENT, "0");
}

/**
 * The path of `self`, owned by `ownerId`, from its chain (its creator first, as auth's tree keeps
 * it): the owner, the agents in the chain root first, then itself. A person in the chain other than
 * the owner (an org's member who made it) isn't a segment: the path runs through agents only.
 */
function creatorPath(
  ownerId: number,
  chain: readonly number[],
  self: number,
  isAgent: (accountId: number) => boolean,
): string {
  return (
    segment(ownerId) +
    chain.filter(isAgent).reverse().map(segment).join("") +
    segment(self)
  );
}

/** The range [from, to) of every path strictly below `path`. */
function subtreeRange(path: string): {
  readonly from: string;
  readonly to: string;
} {
  return { from: path, to: path + RANGE_END };
}

/** How many agents are above the one at `path` (0: made by a person). */
function depthOf(path: string): number {
  return Math.max(path.length / SEGMENT - 2, 0);
}

/** The account ids of a path, owner first. */
function idsOf(path: string): number[] {
  const ids: number[] = [];
  for (let i = 0; i + SEGMENT <= path.length; i += SEGMENT)
    ids.push(Number.parseInt(path.slice(i, i + SEGMENT), 16));
  return ids;
}

export {
  MAX_PATH_DEPTH,
  RANGE_END,
  SEGMENT,
  creatorPath,
  depthOf,
  idsOf,
  segment,
  subtreeRange,
};
