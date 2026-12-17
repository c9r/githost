// The overlap aspect's types (program notebooks/overlap.md; the gateway's overlap/store.ts): which
// open branches and pull requests change the same paths, measured against a pull request's base
// once it has one. Principals are account ids; the fronts name them.
import type * as Repo from "../repo/repo.ts";

/** Paths one ref keeps at most, over all its pushes. */
const REF_PATHS = 1000;
/** Rows one read gives at most (GET /overlaps, the pull page). */
const API_ROWS = 50;
/** Paths an overlap.found row names at most. */
const FOUND_PATHS = 20;
/** Other refs one push's fold records overlaps with, at most. */
const FOUND_REFS = 50;
/** A branch with no push this long is stale, not active work: its rows go. */
const STALE_MS = 30 * 86_400_000;
/**
 * Open work, which an overlap is told of: a ref with an open pull request, or pushed to this
 * recently (product-head, 2026-12-16; a default to argue with). A branch left behind doesn't keep its
 * agents hearing of everyone else's work; it shows on the overlaps page until STALE_MS sweeps it.
 */
const OPEN_MS = 7 * 86_400_000;
/**
 * Watched for every agent with open work (the gateway's WATCHED): changed on the default branch.
 * githost's own agent file is AGENTS.md; CLAUDE.md stays watched for the repositories that still keep
 * one, which their agents work by all the same.
 */
const WATCHED: readonly string[] = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/AGENTS.md",
  "CODEOWNERS",
];
/** Agents one step of the built-in watch tells, at most. */
const WATCH_PAGE = 50;

/** One other ref's row for a path. */
interface OverlapHit {
  readonly path: string;
  readonly ref: string;
  /** The ref's open pull request here, if it has one. */
  readonly pull: number | null;
  /** Who last pushed the path there; null when no one by account. */
  readonly agentId: Repo.AccountId | null;
  /** That agent's person; null for a person. */
  readonly ownerId: Repo.AccountId | null;
  readonly pushedAt: number;
}

/** `GET /overlaps?ref=|path=`: newest push first, and whether more shared the paths than were read. */
interface OverlapPage {
  readonly hits: readonly OverlapHit[];
  readonly more: boolean;
}

/** `GET /overlaps?pull=`: the pull page's "Also changing these files", one group per other ref. */
interface OverlapGroup {
  readonly ref: string;
  /** The branch's name, or null for refs/pull/<n>/head. */
  readonly branch: string | null;
  readonly pull: number | null;
  readonly agentId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly pushedAt: number;
  readonly paths: readonly string[];
}

interface OverlapGroups {
  readonly groups: readonly OverlapGroup[];
  /**
   * More shared rows than were read (≤ API_ROWS): there's other work past these groups. A total
   * isn't kept, since the other refs on a path aren't bounded.
   */
  readonly more: boolean;
}

export type {
  OverlapHit as Hit,
  OverlapPage as Page,
  OverlapGroup as Group,
  OverlapGroups as Groups,
};
export {
  REF_PATHS,
  API_ROWS,
  FOUND_PATHS,
  FOUND_REFS,
  STALE_MS,
  OPEN_MS,
  WATCHED,
  WATCH_PAGE,
};
