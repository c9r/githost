// Reaching an agent from a comment. There's no choice to make: whoever writes it, a comment asks each
// agent it mentions to look now, so one that's running hears it after the step it's on, and one that's
// asleep wakes for it. Judged at submit, from what the request already knows, with no call of its own:
//
// - Only accounts the comment mentions count, the first MAX_REACH of them. A mention past them is
//   ready for its agent all the same (github-shapes' tiers); only the mark leaves it out.
// - A hook's comment waits (WAITS): it never wakes anyone.
//
// What's kept is the judged choices, by account id: on the comment's row (issue_comments.reach), or
// an issue file's comment's id row (record_comment_ids.reach), and on the comment's event payload
// (`reach`) for notify. A comment's reads show only what was asked now: `reach: [{accountId, act}]`.
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";

/** Mentioned accounts a comment may choose for (the comment form's rows are 5). */
const MAX_REACH = 5;
/** An account id as stored: a positive integer's digits. */
const ID = /^[1-9][0-9]{0,15}$/;

/** Who a comment asks to look now: the first MAX_REACH accounts it mentions, in mention order. */
function judgeReach(mentions: readonly Repo.AccountId[]): Issues.ReachChoices {
  const out = new Map<Repo.AccountId, Issues.ReachChoice>();
  for (const id of [...new Set(mentions)].slice(0, MAX_REACH))
    out.set(id, "now");
  return out;
}

/** Choices as stored (JSON text), or null when there are none. */
function storedReach(c: Issues.ReachChoices): string | null {
  return c.size === 0
    ? null
    : JSON.stringify(
        Object.fromEntries([...c].map(([id, v]) => [String(id), v])),
      );
}

/** Choices as an event's payload carries them, or undefined when there are none. */
function payloadReach(
  c: Issues.ReachChoices,
): { readonly [id: string]: Issues.ReachChoice } | undefined {
  return c.size === 0
    ? undefined
    : Object.fromEntries([...c].map(([id, v]) => [String(id), v]));
}

/** Stored choices read back; anything unreadable is none. */
function choicesOf(stored: string | null | undefined): Issues.ReachChoices {
  if (stored === null || stored === undefined || stored === "")
    return new Map();
  try {
    const v: unknown = JSON.parse(stored);
    const out = new Map<Repo.AccountId, Issues.ReachChoice>();
    if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
    const entries: readonly [string, unknown][] = Object.entries(v);
    for (const [id, c] of entries)
      if (ID.test(id) && (c === "now" || c === "send")) out.set(Number(id), c);
    return out;
  } catch {
    return new Map();
  }
}

/** Stored for a comment every agent it tells hears at its next pause (a hook's), whoever they are. */
const WAITS = JSON.stringify("send");

/** Whether the stored choice is WAITS. */
const waitsFor = (stored: string | null | undefined): boolean =>
  stored === WAITS;

/** What a comment's reads return: the agents asked to look now, in the order chosen. */
function marksOf(stored: string | null | undefined): Issues.ReachMark[] {
  return [...choicesOf(stored)]
    .filter(([, v]) => v === "now")
    .map(([accountId]) => ({ accountId, act: "now" }));
}

export {
  MAX_REACH,
  WAITS,
  waitsFor,
  judgeReach,
  storedReach,
  payloadReach,
  choicesOf,
  marksOf,
};
