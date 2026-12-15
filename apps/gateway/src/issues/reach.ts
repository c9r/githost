// Reaching an agent from a comment (program repository, project/design
// projects/design/review/reach-agent/DESIGN.md; project/collab projects/collab/notebooks/reach.md).
//
// A comment that mentions agents may say, per mentioned login, how each hears it: `now` (interrupt a
// working agent, wake an asleep one) or `send` (read at its next pause). The server judges the ask
// here, at submit, from what the request already knows, with no call of its own:
//
// - Only logins the comment mentions count, the first MAX_REACH of them; the rest are ignored.
// - A `now` stands only when the commenter may write to the repository (the teammate test, and the
//   agent's own person, who can write to their own repository). Anyone else's `now` becomes `send`.
// - A login the commenter didn't choose for is left out: its default depends on the agent's state,
//   which only notify and runner see, so they apply it.
//
// What's kept is the judged choices, `{login: "now"|"send"}`: on the comment's row for a database
// comment (comments.reach), and on the comment file's id row for an issue file's (file_comment_ids.reach,
// with a `Reach-Now:` trailer on its commit for git's own record). Each goes to notify on the mention's
// participant (`reach`). A comment's reads show only what was asked now: `reach: [{agent, act: "now"}]`,
// "ines commented and asked builder-7 to look now". What happened to the agent shows on its own pages.

import { peopleMentions } from "./store";

import type { Choices, ReachMark } from "./reach-types";

export type { Choice, Choices, ReachMark } from "./reach-types";

/** Mentioned logins a comment may choose for (the comment form's rows are 5). */
export const MAX_REACH = 5;

/** The most entries a request's `reach` may carry. Past it, 422. */
const MAX_ASKED = 50;

const LOGIN = /^[a-z0-9](?:[a-z0-9._-]{0,99})$/i;

/**
 * A request body's `reach`, validated: absent or null is no choice; otherwise an object of login to
 * "now" or "send". A string is the reason to refuse with 422.
 */
export function parseReach(v: unknown): Choices | string {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v))
    return 'reach must be an object of login to "now" or "send"';
  const entries: [string, unknown][] = Object.entries(v);
  if (entries.length > MAX_ASKED)
    return `reach may name at most ${MAX_ASKED} logins`;
  const out: Choices = {};
  for (const [login, c] of entries) {
    const l = login.replace(/^@/, "");
    if (!LOGIN.test(l)) return `reach: ${JSON.stringify(login)} is not a login`;
    if (c !== "now" && c !== "send")
      return `reach.${l} must be "now" or "send"`;
    out[l.toLowerCase()] = c;
  }
  return out;
}

/**
 * The choices that stand for a comment's text: of the first MAX_REACH logins it mentions, those
 * the commenter chose for, `now` kept only when `mayNow` (they may write here).
 */
export function judgeReach(
  text: string,
  asked: Choices,
  mayNow: boolean,
): Choices {
  const out: Choices = {};
  const mentioned = [
    ...new Set(peopleMentions(text).map((l) => l.toLowerCase())),
  ].slice(0, MAX_REACH);
  for (const login of mentioned) {
    const c = asked[login];
    if (c === undefined) continue;
    out[login] = c === "now" && mayNow ? "now" : "send";
  }
  return out;
}

/** A request's ask, before its texts are known (a review's summary and line comments): judged for
 *  each text where it's written (judgeAsk). */
export type ReachAsk = { asked: Choices; mayNow: boolean };

/** judgeReach for an ask that may be absent: none asked is no choice. */
export const judgeAsk = (text: string, ask: ReachAsk | undefined): Choices =>
  ask === undefined || Object.keys(ask.asked).length === 0
    ? {}
    : judgeReach(text, ask.asked, ask.mayNow);

/** Choices as stored (JSON text), or null when there are none. */
export const storedReach = (c: Choices): string | null =>
  Object.keys(c).length === 0 ? null : JSON.stringify(c);

/** Stored choices read back; anything unreadable is none. */
export function choicesOf(stored: string | null | undefined): Choices {
  if (stored === null || stored === undefined || stored === "") return {};
  try {
    const v: unknown = JSON.parse(stored);
    const p = parseReach(v);
    return typeof p === "string" ? {} : p;
  } catch {
    return {};
  }
}

/** The agents asked to look now, in the order chosen. */
export const nowMarks = (c: Choices): ReachMark[] =>
  Object.entries(c)
    .filter(([, v]) => v === "now")
    .map(([agent]) => ({ agent, act: "now" }));

/** What a comment's reads return from its stored choices. */
export const marksOf = (stored: string | null | undefined): ReachMark[] =>
  nowMarks(choicesOf(stored));

/** A read's `reach` field: present only when it asked an agent to look now. */
export function reachField(c: Choices): { reach?: ReachMark[] } {
  const reach = nowMarks(c);
  return reach.length > 0 ? { reach } : {};
}

/** The commit trailers an issue file's comment carries for its `now` choices. */
export const reachTrailers = (c: Choices): string =>
  Object.entries(c)
    .filter(([, v]) => v === "now")
    .map(([l]) => `Reach-Now: ${l}`)
    .join("\n");
