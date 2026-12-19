// When the viewer last looked at /agents, for "landed since you looked": kept in a cookie, so a
// look writes nothing on the host (MECHANISMS.md §1: nothing writes when nothing changed). The
// cookie holds two times, `<before>.<last>`: a look within LOOK_GAP of the last keeps `before`, so a
// reload doesn't empty the page. When the owner's feed lands with its per-reader cursor (§6), this
// gives way to it.

import type { AstroCookies } from "astro";

const COOKIE = "agents_seen";
/** Looks closer together than this are one visit. */
const LOOK_GAP = 30 * 60_000;
const DAY = 24 * 60 * 60_000;

export interface SeenWindow {
  /** Since when, in ms. */
  readonly since: number;
  /** "day" or "week" where asked; null: since the last look. */
  readonly param: "day" | "week" | null;
  /** The window in words, for a heading: "Since your last visit", "Today", "This week". */
  readonly label: string;
}

/** Reads the window `asked` for (or the last look), and records this look. */
export function seenWindow(
  cookies: AstroCookies,
  asked: string | null,
  now: number,
  secure: boolean,
): SeenWindow {
  const raw = cookies.get(COOKIE)?.value ?? "";
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(raw);
  const before = m === null ? null : Number(m[1]);
  const last = m === null ? null : Number(m[2]);
  // The look this visit compares with: the one before this visit began.
  const looked = last === null ? null : now - last < LOOK_GAP ? before : last;
  // 0: no visit before this one, so a reload on a first visit still reads "Today".
  const keep = looked ?? 0;
  cookies.set(COOKIE, `${String(keep)}.${String(now)}`, {
    path: "/agents",
    httpOnly: true,
    sameSite: "lax",
    secure,
    maxAge: 60 * 60 * 24 * 90,
  });
  if (asked === "day")
    return { since: now - DAY, param: "day", label: "Today" };
  if (asked === "week")
    return { since: now - 7 * DAY, param: "week", label: "This week" };
  // Never looked (or a look of just now): the last day.
  return looked === null || looked === 0 || looked >= now
    ? { since: now - DAY, param: null, label: "Today" }
    : { since: looked, param: null, label: "Since your last visit" };
}
