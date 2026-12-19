// Reading a goal without casts, from the account/goal fact and from the row's goal_said: each answers
// undefined for what isn't one, or is longer than a page of rows should carry.
import { isInt, isObject, isStr } from "../tenant-parse.ts";
import type * as Listing from "./listing.ts";

/** A goal's states, and what one's evidence is (auth's goal aspect). */
const STATES: readonly Listing.GoalState[] = [
  "working",
  "says_done",
  "idle",
  "done",
  "cleared",
];
const EVIDENCE_KINDS: readonly Listing.Evidence["kind"][] = [
  "pull_request",
  "check_run",
  "deployment",
  "comment",
];
/** The longest sentence or reason a goal fact carries, the most evidence, and the longest of each. */
const MAX_WORDS = 280;
const MAX_EVIDENCE = 5;
const MAX_EVIDENCE_REF = 500;

/** A claim's or a call's evidence; undefined when it isn't some. */
function evidenceOf(v: unknown): Listing.Evidence[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_EVIDENCE) return undefined;
  const items = v.flatMap((e: unknown) => {
    if (!isObject(e) || !isStr(e.ref) || e.ref.length > MAX_EVIDENCE_REF)
      return [];
    const kind = EVIDENCE_KINDS.find((k) => k === e.kind);
    return kind === undefined ? [] : [{ kind, ref: e.ref }];
  });
  return items.length === v.length ? items : undefined;
}

function claimOf(v: unknown): Listing.GoalClaim | undefined {
  if (!isObject(v) || !isInt(v.at)) return undefined;
  const evidence = evidenceOf(v.evidence);
  return evidence === undefined ? undefined : { at: v.at, evidence };
}

function callOf(v: unknown): Listing.GoalCall | undefined {
  if (
    !isObject(v) ||
    !isInt(v.at) ||
    !isInt(v.by) ||
    !isStr(v.reason) ||
    v.reason.length > MAX_WORDS ||
    (v.verdict !== "done" && v.verdict !== "not_yet")
  )
    return undefined;
  const evidence = evidenceOf(v.evidence);
  return evidence === undefined
    ? undefined
    : { verdict: v.verdict, by: v.by, at: v.at, reason: v.reason, evidence };
}

export { MAX_WORDS, STATES, callOf, claimOf, evidenceOf };
