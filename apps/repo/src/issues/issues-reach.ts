// Reaching an agent from a comment (gateway issues/reach.ts, ported; project/collab notebooks
// reach.md). A comment that mentions agents may say, per mentioned account, how each hears it:
// `now` (interrupt a working agent, wake an asleep one) or `send` (read at its next pause). The ask
// is judged here, at submit, from what the request already knows, with no call of its own:
//
// - Only accounts the comment mentions count, the first MAX_REACH of them; the rest are ignored.
// - A `now` stands only when the commenter may write here. Anyone else's `now` becomes `send`.
// - An account the commenter didn't choose for is left out: its default depends on the agent's
//   state, which only notify and the runner see, so they apply it.
//
// What's kept is the judged choices, by account id: on the comment's row (issue_comments.reach), or
// an issue file's comment's id row (record_comment_ids.reach), and on the comment's event payload
// (`reach`) for notify. A comment's reads show only what was asked now: `reach: [{accountId, act}]`.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";

/** Mentioned accounts a comment may choose for (the comment form's rows are 5). */
const MAX_REACH = 5;
/** The most entries a request's `reach` may carry. Past it, 422. */
const MAX_ASKED = 50;

const ID = /^[1-9][0-9]{0,15}$/;

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/**
 * A request body's `reach`: absent or null is no choice; otherwise an object of account id to "now"
 * or "send". 422 otherwise.
 */
function parseReach(v: unknown): Issues.ReachChoices {
  if (v === undefined || v === null) return new Map();
  if (typeof v !== "object" || Array.isArray(v))
    invalid('reach must be an object of account id to "now" or "send"');
  const entries = Object.entries(v as Readonly<Record<string, unknown>>);
  if (entries.length > MAX_ASKED)
    invalid("reach may name at most " + String(MAX_ASKED) + " accounts");
  const out = new Map<Repo.AccountId, Issues.ReachChoice>();
  for (const [id, c] of entries) {
    if (!ID.test(id))
      invalid("reach: " + JSON.stringify(id) + " is not an account id");
    if (c !== "now" && c !== "send")
      invalid("reach." + id + ' must be "now" or "send"');
    out.set(Number(id), c);
  }
  return out;
}

/**
 * The choices that stand: of the first MAX_REACH accounts the comment mentions, those the commenter
 * chose for, `now` kept only when `mayNow` (they may write here). In mention order.
 */
function judgeReach(
  mentions: readonly Repo.AccountId[],
  asked: Issues.ReachChoices,
  mayNow: boolean,
): Issues.ReachChoices {
  const out = new Map<Repo.AccountId, Issues.ReachChoice>();
  for (const id of [...new Set(mentions)].slice(0, MAX_REACH)) {
    const c = asked.get(id);
    if (c === undefined) continue;
    out.set(id, c === "now" && mayNow ? "now" : "send");
  }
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
    return parseReach(JSON.parse(stored));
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
  parseReach,
  judgeReach,
  storedReach,
  payloadReach,
  choicesOf,
  marksOf,
};
