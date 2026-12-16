// The places aspect's logic, run inside the payer's Tenant. Synchronous SQL with no await, so two
// holders asking at once are answered one after the other and never both given the last place.
//
// Who gets a free place: whoever has waited longest, holder by holder. One that's given places goes
// to the back of the line for the rest it wants, so a repository with a 256-job matrix takes turns
// with another that wants one. Places kept for those ahead in line aren't kept for long: they're
// told, at most TELL of them at a time, and one that doesn't ask within ANSWER_MS is passed over.
// Every ask tells the next ones, so a free place finds its way down the line however long it is.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as PlacesSql from "./places-sql.ts";
import type * as Places from "./places.ts";

/** How many of each kind run at once for a payer, unless the operator says otherwise. */
const DEFAULT_PLACES = 20;
/** How long a place is good for: a holder renews well within it. */
const LEASE_MS = 15 * 60_000;
/** A holder that hasn't asked in this long no longer waits. */
const QUIET_MS = LEASE_MS;
/** How many are told when places are free. */
const TELL = 2;
/** How long one that was told has before others go ahead of it. A session asks once a minute. */
const ANSWER_MS = 90_000;
/** The most names in one ask, its two lists together: past what a repository may have active. */
const MAX_NAMES = 2000;
/** The longest name, and holder. */
const MAX_NAME = 64;
/** The most places the operator may give one payer. */
const MAX_PLACES = 10_000;

const KINDS: readonly Places.Kind[] = ["job", "session"];

const placesOf = (sql: SqlStorage, kind: Places.Kind): number =>
  PlacesSql.selectLimit(sql, kind) ?? DEFAULT_PLACES;

/** Answer an ask, and who to tell that a place is free. In the caller's transaction. */
function ask(
  sql: SqlStorage,
  body: Places.Ask,
  now: number,
): { readonly answer: Places.Answer; readonly tell: readonly string[] } {
  const { kind, holder } = body;
  PlacesSql.dropLapsed(sql, kind, now);
  PlacesSql.dropQuiet(sql, kind, now - QUIET_MS);
  const places = placesOf(sql, kind);
  const until = now + LEASE_MS;
  const had = new Set(PlacesSql.selectHeld(sql, kind, holder));
  const holds = new Set(body.holds);
  const wants = [...new Set(body.wants)].filter((n) => !holds.has(n));
  // An ask whose answer was lost: what it was given then is still its own.
  const kept = wants.filter((n) => had.has(n));
  const more = wants.filter((n) => !had.has(n));
  const since = PlacesSql.selectWait(sql, kind, holder)?.since ?? now;
  const free =
    places -
    PlacesSql.countTaken(sql, kind, holder) -
    holds.size -
    kept.length -
    PlacesSql.wantedBefore(sql, { kind, holder, since, told: now - ANSWER_MS });
  const taken = more.slice(0, Math.max(0, free));
  const granted = wants.filter((n) => had.has(n) || taken.includes(n));
  PlacesSql.putHeld(sql, kind, holder, [...holds, ...granted], until);
  const left = more.length - taken.length;
  if (left === 0) PlacesSql.dropWait(sql, kind, holder);
  else
    PlacesSql.putWait(sql, {
      kind,
      holder,
      wanted: left,
      since: taken.length > 0 ? now : since,
      askedAt: now,
    });
  const all = PlacesSql.countTaken(sql, kind, null);
  // The asker has just heard: what's free now is for those ahead of it, or for anyone.
  const tell =
    places > all ? PlacesSql.takeUntold(sql, kind, TELL, holder, now) : [];
  return { answer: { granted, places, taken: all, until }, tell };
}

/** The operator's number for a kind, and who to tell now that it may be higher. */
function set(
  sql: SqlStorage,
  body: Places.Set,
  now: number,
): readonly string[] {
  PlacesSql.putLimit(sql, body);
  PlacesSql.dropLapsed(sql, body.kind, now);
  return placesOf(sql, body.kind) > PlacesSql.countTaken(sql, body.kind, null)
    ? PlacesSql.takeUntold(sql, body.kind, TELL, null, now)
    : [];
}

/** Both kinds as they stand. */
function state(sql: SqlStorage, now: number): Places.State {
  const of = (kind: Places.Kind) => {
    PlacesSql.dropLapsed(sql, kind, now);
    PlacesSql.dropQuiet(sql, kind, now - QUIET_MS);
    return {
      places: placesOf(sql, kind),
      taken: PlacesSql.countTaken(sql, kind, null),
      waiting: PlacesSql.countWaiting(sql, kind),
    };
  };
  return { job: of("job"), session: of("session") };
}

export {
  ANSWER_MS,
  DEFAULT_PLACES,
  KINDS,
  LEASE_MS,
  MAX_NAME,
  MAX_NAMES,
  MAX_PLACES,
  QUIET_MS,
  TELL,
  ask,
  set,
  state,
};
