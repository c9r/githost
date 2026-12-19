// In the browser: every `<time data-f>` (components/Time.astro) written again in the browser's own
// zone, with its hover text. The server writes moments in the zone the request carried, which is
// the browser's own once a page has set the `tz` cookie (rememberZone, below); this covers the renders that
// couldn't know it (a stranger's cached page, which reads relative) and a guess from the address
// that was wrong. lib/format.ts reads the browser's zone here, so it writes what the server would.
import {
  clock,
  longDate,
  moment,
  momentDay,
  relative,
  lasting,
  relativeWords,
  timeOfDay,
} from "./format.ts";

const write: Record<string, (ms: number) => string> = {
  moment,
  clock,
  time: timeOfDay,
  long: longDate,
  lasting,
  words: relativeWords,
  date: momentDay,
  relative,
};

/** `el` written in the browser's zone, when it's a `<time data-f>` with a readable `datetime`. */
export function localize(el: HTMLTimeElement): void {
  const ms = Date.parse(el.dateTime);
  const f = write[el.dataset.f ?? ""];
  if (!Number.isFinite(ms) || f === undefined) return;
  const text = f(ms);
  if (el.textContent !== text) el.textContent = text;
  const verb = el.dataset.v;
  const title = verb === undefined ? moment(ms) : `${verb} ${moment(ms)}`;
  if (el.title !== title) el.title = title;
}

/** Every `<time data-f>` at or under `root`. */
export function localizeAll(root: ParentNode | Element): void {
  if (root instanceof HTMLTimeElement && root.dataset.f !== undefined)
    localize(root);
  for (const el of root.querySelectorAll<HTMLTimeElement>("time[data-f]"))
    localize(el);
}

/** The browser's zone in the `tz` cookie (lib/zone.ts reads it), for a year, when it isn't there already. */
export function rememberZone(): void {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cookie = `tz=${encodeURIComponent(zone)}`;
  if (document.cookie.split("; ").includes(cookie)) return;
  const secure = location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${cookie}; path=/; max-age=31536000; samesite=lax${secure}`;
}
