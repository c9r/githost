// The places aspect's logic, run inside the payer's Tenant. Synchronous SQL with no await, so two
// holders asking at once are answered one after the other and never both given the last place.
//
// Who gets a free place: whoever has waited longest, holder by holder. One that's given places goes
// to the back of the line for the rest it wants, so a repository with a 256-job matrix takes turns
// with another that wants one. Places kept for those ahead in line aren't kept for long: they're
// told, at most TELL of them at a time, and one that doesn't ask within ANSWER_MS is passed over.
// Every ask tells the next ones, so a free place finds its way down the line however long it is.
//
// Hours a day: each ask adds the time the asker's places were held since their last renewal to the
// kind's use today (UTC), and a place that lapses adds its last lease. Once a kind's hours are spent,
// an ask is given nothing, its places go and its wait with them, and it's told until when: a start
// that couldn't run today doesn't wait for it, and what runs is asked to stop.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as PlacesSql from "./places-sql.ts";
import type * as Places from "./places.ts";

/** How many jobs, and sessions, run at once for a payer, unless the operator says otherwise. */
const DEFAULT_PLACES = 20;
/** How many containers: each costs the operator by the second, so few for a stranger's account. */
const DEFAULT_CONTAINERS = 2;
/** Containers' hours a day, together. Jobs and sessions have none unless the operator sets them. */
const DEFAULT_CONTAINER_HOURS = 8;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The most hours a day the operator may give a kind: a thousand containers all day. */
const MAX_HOURS = 24_000;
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

const KINDS: readonly Places.Kind[] = ["job", "session", "container"];

const dayOf = (now: number): number => Math.floor(now / DAY_MS);

/** A kind's numbers: the operator's, else the default. */
function limitsOf(
  sql: SqlStorage,
  kind: Places.Kind,
): { readonly places: number; readonly hours: number | null } {
  const set = PlacesSql.selectLimit(sql, kind);
  const container = kind === "container";
  return {
    places: set.places ?? (container ? DEFAULT_CONTAINERS : DEFAULT_PLACES),
    hours: set.hours ?? (container ? DEFAULT_CONTAINER_HOURS : null),
  };
}

/** Lapsed places go, their last lease added to today's use. */
function lapse(sql: SqlStorage, kind: Places.Kind, now: number): void {
  PlacesSql.addUse(
    sql,
    kind,
    dayOf(now),
    PlacesSql.dropLapsed(sql, kind, now, LEASE_MS),
  );
}

/** Whether `kind`'s hours today are spent. */
const spentOf = (
  sql: SqlStorage,
  kind: Places.Kind,
  hours: number | null,
  now: number,
): boolean =>
  hours !== null && PlacesSql.selectUse(sql, kind, dayOf(now)) >= hours * HOUR_MS;

/** Answer an ask, and who to tell that a place is free. In the caller's transaction. */
function ask(
  sql: SqlStorage,
  body: Places.Ask,
  now: number,
): { readonly answer: Places.Answer; readonly tell: readonly string[] } {
  const { kind, holder } = body;
  lapse(sql, kind, now);
  PlacesSql.dropQuiet(sql, kind, now - QUIET_MS);
  const { places, hours } = limitsOf(sql, kind);
  const heldUntil = PlacesSql.selectHeldUntil(sql, kind, holder);
  // What the asker's places ran since each was last renewed, each at most a lease.
  PlacesSql.addUse(
    sql,
    kind,
    dayOf(now),
    heldUntil.reduce(
      (sum, p) =>
        sum + Math.min(LEASE_MS, Math.max(0, now - (p.until - LEASE_MS))),
      0,
    ),
  );
  if (spentOf(sql, kind, hours, now)) {
    PlacesSql.putHeld(sql, kind, holder, [], now);
    PlacesSql.dropWait(sql, kind, holder);
    return {
      answer: {
        granted: [],
        places,
        taken: PlacesSql.countTaken(sql, kind, null),
        ahead: 0,
        until: (dayOf(now) + 1) * DAY_MS,
        spent: true,
        hours,
      },
      tell: [],
    };
  }
  const until = now + LEASE_MS;
  const had = new Set(heldUntil.map((p) => p.name));
  const holds = new Set(body.holds);
  const wants = [...new Set(body.wants)].filter((n) => !holds.has(n));
  // An ask whose answer was lost: what it was given then is still its own.
  const kept = wants.filter((n) => had.has(n));
  const more = wants.filter((n) => !had.has(n));
  const since = PlacesSql.selectWait(sql, kind, holder)?.since ?? now;
  const ahead = PlacesSql.wantedBefore(sql, {
    kind,
    holder,
    since,
    told: now - ANSWER_MS,
  });
  const free =
    places -
    PlacesSql.countTaken(sql, kind, holder) -
    holds.size -
    kept.length -
    ahead;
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
  return {
    answer: {
      granted,
      places,
      taken: all,
      ahead: left === 0 ? 0 : ahead,
      until,
      spent: false,
      hours,
    },
    tell,
  };
}

/** The operator's numbers for a kind, and who to tell now that there may be room. */
function set(
  sql: SqlStorage,
  body: Places.Set,
  now: number,
): readonly string[] {
  PlacesSql.putLimit(sql, body);
  lapse(sql, body.kind, now);
  const { places, hours } = limitsOf(sql, body.kind);
  return places > PlacesSql.countTaken(sql, body.kind, null) &&
    !spentOf(sql, body.kind, hours, now)
    ? PlacesSql.takeUntold(sql, body.kind, TELL, null, now)
    : [];
}

/** Every kind as it stands. */
function state(sql: SqlStorage, now: number): Places.State {
  const of = (kind: Places.Kind) => {
    lapse(sql, kind, now);
    PlacesSql.dropQuiet(sql, kind, now - QUIET_MS);
    const { places, hours } = limitsOf(sql, kind);
    return {
      places,
      taken: PlacesSql.countTaken(sql, kind, null),
      waiting: PlacesSql.countWaiting(sql, kind),
      hours,
      usedMs: PlacesSql.selectUse(sql, kind, dayOf(now)),
    };
  };
  return { job: of("job"), session: of("session"), container: of("container") };
}

export {
  ANSWER_MS,
  DAY_MS,
  DEFAULT_CONTAINER_HOURS,
  DEFAULT_CONTAINERS,
  DEFAULT_PLACES,
  KINDS,
  LEASE_MS,
  MAX_NAME,
  MAX_NAMES,
  MAX_HOURS,
  MAX_PLACES,
  QUIET_MS,
  TELL,
  ask,
  set,
  state,
};
