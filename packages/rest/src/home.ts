// Home's totals (MECHANISMS.md "Home"; projects/product/home.md): how the work is going for everyone
// the signed-in person answers for, which is their own agents and those of the organizations they
// own. Each owner's Tenant keeps its totals as things change, so a read is one call per owner, at most
// MAX_OWNERS of them. An owner that fails, or is past the last, is named in `left_out`, and the totals
// say they're without it. If none answers, the read fails: it never answers zero.
import { accountsByIds, isAgentId, namedByIds } from "@githost/directory/read";
import * as Ending from "@githost/auth/ending";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { viewSources } from "@githost/repo/tenant";
import { listedShape, namedIn } from "./agents.ts";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import { signedIn } from "./names.ts";
import { cursorOf, keyOf, limitOf, type PageQuery } from "./page.ts";

/** The owners one read answers for: the person and the organizations they own, in that order. */
export const MAX_OWNERS = 4;

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  // The person's organizations (1), each owner's Tenant (MAX_OWNERS), the owners' names (1).
  homeStops: 2 + MAX_OWNERS,
  homeSpend: 2 + MAX_OWNERS,
  homeStatuses: 2 + MAX_OWNERS,
  home: 2 + MAX_OWNERS,
} as const;

/** Leads one answer names over every owner, most spent today first. */
const MAX_LEADS = 20;
/** The reader's days answered, today included. */
const DAYS = 8;

/** An owner left out of the totals, and why. */
export interface LeftOut {
  readonly owner: string;
  readonly reason: "unread" | "past-the-last";
}

/** The owners one read answers for, and those past the last. */
export interface Owners {
  readonly ids: readonly number[];
  readonly past: readonly number[];
}

/** The person's own account, then the organizations they own, by id; null for an agent. */
export async function ownersOf(deps: Deps): Promise<Owners> {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Home is a person's: an agent reads its own agents at /user/agents",
    });
  const { sources } = await viewSources(deps.tenant, {
    tenantId: viewer.accountId,
  });
  return ownersIn(viewer.accountId, sources);
}

/** ownersOf, from the person's sources already read (Tenant.viewSources). */
export function ownersIn(
  viewer: number,
  sources: readonly {
    readonly sourceId: number;
    readonly role: string | null;
  }[],
): Owners {
  const owned = sources
    .filter((s) => s.role === "owner" && s.sourceId !== viewer)
    .map((s) => s.sourceId)
    .sort((a, b) => a - b);
  const ids = [viewer, ...owned];
  return { ids: ids.slice(0, MAX_OWNERS), past: ids.slice(MAX_OWNERS) };
}

/** One owner's answer. */
interface Read<T> {
  readonly owner: number;
  readonly a: T;
}

/** Each owner's answer, and the owners that failed. 503 when none answers. */
function answered<T>(
  what: string,
  ids: readonly number[],
  answers: readonly PromiseSettledResult<T>[],
): { readonly read: Read<T>[]; readonly unread: number[] } {
  const read: Read<T>[] = [];
  const unread: number[] = [];
  answers.forEach((r, i) => {
    const owner = ids[i];
    if (owner === undefined) return;
    if (r.status === "fulfilled") read.push({ owner, a: r.value });
    else {
      console.error(what + ": owner", owner, r.reason);
      unread.push(owner);
    }
  });
  if (read.length === 0)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "None of the owners you answer for could be read; try again shortly",
    });
  return { read, unread };
}

/** The owners an answer is without, by name. */
const leftOutOf = (
  login: (id: number) => string,
  past: readonly number[],
  unread: readonly number[],
): LeftOut[] => [
  ...past.map((id): LeftOut => ({ owner: login(id), reason: "past-the-last" })),
  ...unread.map((id): LeftOut => ({ owner: login(id), reason: "unread" })),
];

/** What a stop's `about` names, as a page reads it. */
function aboutShape(
  origin: string,
  about: string,
  login: string | null,
  typeOf: (accountId: number) => "User" | "Organization",
): {
  readonly type: "Bot" | "User" | "Organization" | "machine";
  readonly login: string | null;
  readonly id: string;
  readonly html_url: string | null;
} {
  const [kind = "", id = ""] = about.split(/:(.*)/s);
  if (kind === "runner")
    return { type: "machine", login: null, id, html_url: null };
  const accountId = Number(id);
  return {
    type: isAgentId(accountId) ? "Bot" : typeOf(accountId),
    login,
    id,
    html_url: login === null ? null : origin + "/" + login,
  };
}

/** A time that's always there, as the answer writes it. */
const whenOf = (ms: number): string => iso(ms) ?? "";

/** The one act beside a cause, and whether githost takes it by itself. */
function nextShape(cause: string, until: number | null) {
  const act = Ending.isCause(cause)
    ? Ending.nextOf(cause, until !== null)
    : "restart";
  return { act, by_itself: act === "wait" };
}

/** What each owner's Tenant answered: the owners read, their names, and those left out. */
interface OwnersRead<T> {
  readonly ids: readonly number[];
  readonly names: Awaited<ReturnType<typeof accountsByIds>>;
  readonly read: readonly Read<T>[];
  readonly leftOut: readonly LeftOut[];
}

/**
 * One call to each owner's Tenant, at once, with the owners' names beside them. An owner whose call
 * fails is left out by name; if every one fails, so does the read.
 */
async function eachOwner<T>(
  deps: Deps,
  what: string,
  { ids, past }: Owners,
  call: (tenantId: number) => Promise<T>,
): Promise<OwnersRead<T>> {
  const [names, answers] = await Promise.all([
    accountsByIds(deps.directory, [...ids, ...past]),
    Promise.allSettled(ids.map((id) => call(id))),
  ]);
  const login = (id: number): string => names.get(id)?.login ?? String(id);
  const { read, unread } = answered(what, ids, answers);
  const leftOut = leftOutOf(login, past, unread);
  return { ids, names, read, leftOut };
}

/** An owner's login as an answer says it; its id where the directory no longer has it. */
const loginIn =
  (r: OwnersRead<unknown>) =>
  (id: number): string =>
    r.names.get(id)?.login ?? String(id);

/**
 * `GET /user/home/stops`: what stopped the agents the person answers for that nobody chose, by cause
 * and what it's about, most agents first, at most Tenant.Listing.MAX_INCIDENTS of them over every
 * owner. Calls: the person's organizations (1), each owner's GET /agents/incidents (≤ MAX_OWNERS, at
 * once), and the owners' names (1).
 */
export async function homeStops(deps: Deps) {
  return stopsShape(
    deps.origin,
    await eachOwner(deps, "home/stops", await ownersOf(deps), (tenantId) =>
      Tenant.incidents(deps.tenant, { tenantId }),
    ),
  );
}

function stopsShape(origin: string, r: OwnersRead<Tenant.Listing.Incidents>) {
  const { ids, names, read, leftOut } = r;
  const login = loginIn(r);
  const incidents = read
    .flatMap(({ owner, a }) => a.incidents.map((i) => ({ owner, i })))
    .sort((x, y) =>
      y.i.agents === x.i.agents
        ? x.i.since - y.i.since
        : y.i.agents - x.i.agents,
    )
    .slice(0, Tenant.Listing.MAX_INCIDENTS);
  return {
    as_of: whenOf(Date.now()),
    incidents_count: read.reduce((n, { a }) => n + a.total.incidents, 0),
    agents_count: read.reduce((n, { a }) => n + a.total.agents, 0),
    // An owner whose agents from before its listing are still being filled in: its counts are short.
    filling: read.filter(({ a }) => a.filling).map(({ owner }) => login(owner)),
    incidents: incidents.map(({ owner, i }) => ({
      owner: login(owner),
      cause: i.cause,
      about: aboutShape(
        origin,
        i.about,
        i.login,
        // Beside the owners, only a person can be named: someone who made or funded an agent.
        (id) => names.get(id)?.type ?? "User",
      ),
      since: whenOf(i.since),
      until: iso(i.until),
      next: nextShape(i.cause, i.until),
      agents_count: i.agents,
      agents_url:
        origin +
        "/api/v3/" +
        (owner === ids[0] ? "user" : "orgs/" + login(owner)) +
        "/agents?" +
        new URLSearchParams({
          sort: "incident",
          cause: i.cause,
          about: i.about,
        }).toString(),
    })),
    left_out: leftOut,
  };
}

/** The offset of `zone` from UTC at `at`, in ms (local minus UTC). */
function offsetAt(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const n = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (
    Date.UTC(
      n("year"),
      n("month") - 1,
      n("day"),
      n("hour"),
      n("minute"),
      n("second"),
    ) -
    Math.floor(at / 1000) * 1000
  );
}

/** The start of the reader's day `back` days before the one `at` is in, as an instant. */
function dayStart(zone: string, at: number, back: number): number {
  const local = new Date(at + offsetAt(zone, at));
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - back,
  );
  // Midnight's own offset, which a change of clocks between then and `at` moves.
  return midnight - offsetAt(zone, midnight - offsetAt(zone, midnight));
}

/** The reader's IANA time zone, or 422. */
function zoneOf(zone: string | null): string {
  if (zone === null || zone === "") return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "time_zone must be an IANA time zone",
    });
  }
}

const usd = (micro: number): number => Math.round(micro) / 1_000_000;

/**
 * `GET /user/home/spend?time_zone=`: what the agents the person answers for spent today and on each of
 * the 7 days before, in the reader's days, what's left of their budgets and when that runs out at the
 * last hour's pace, and the leads. An estimate at list prices: githost bills nobody for model use.
 * Calls: the person's organizations (1), each owner's GET /agents/spend (≤ MAX_OWNERS, at once), the
 * owners' names (1).
 */
export async function homeSpend(deps: Deps, timeZone: string | null) {
  const days = daysIn(timeZone);
  return spendShape(
    deps.origin,
    days,
    await eachOwner(deps, "home/spend", await ownersOf(deps), (tenantId) =>
      Tenant.spend(deps.tenant, { tenantId }, days.bounds),
    ),
  );
}

/**
 * homeStops and homeSpend in one call an owner, each as it answers alone, for githost's own Home.
 * Calls: those of one of them (BOUNDS.home), or one fewer with the `owners` already read.
 */
export async function home(
  deps: Deps,
  timeZone: string | null,
  owners?: Owners,
) {
  const days = daysIn(timeZone);
  const r = await eachOwner(
    deps,
    "home",
    owners ?? (await ownersOf(deps)),
    (tenantId) => Tenant.home(deps.tenant, { tenantId }, days.bounds),
  );
  return {
    stops: stopsShape(deps.origin, {
      ...r,
      read: r.read.map(({ owner, a }) => ({ owner, a: a.incidents })),
    }),
    spend: spendShape(deps.origin, days, {
      ...r,
      read: r.read.map(({ owner, a }) => ({ owner, a: a.spend })),
    }),
  };
}

/** The reader's days a read answers: their zone, now, and each day's bounds. */
interface Days {
  readonly zone: string;
  readonly now: number;
  readonly bounds: readonly number[];
}

function daysIn(timeZone: string | null): Days {
  const zone = zoneOf(timeZone);
  const now = Date.now();
  return {
    zone,
    now,
    bounds: Array.from({ length: DAYS + 1 }, (_, i) =>
      dayStart(zone, now, DAYS - 1 - i),
    ),
  };
}

function spendShape(
  origin: string,
  { zone, now, bounds }: Days,
  r: OwnersRead<Tenant.Listing.Spending>,
) {
  const { read, leftOut } = r;
  const login = loginIn(r);
  const dates = bounds
    .slice(0, -1)
    .map((b) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
        new Date(b + 1),
      ),
    );
  const daysOf = (list: readonly number[]) =>
    dates.map((date, i) => ({ date, usd: usd(list[i] ?? 0) }));
  const days = dates.map((_, i) =>
    read.reduce((n, { a }) => n + (a.days[i] ?? 0), 0),
  );
  const held = read.filter(({ a }) => a.left !== null);
  const left =
    held.length === 0 ? null : held.reduce((n, { a }) => n + (a.left ?? 0), 0);
  const lastHour = read.reduce((n, { a }) => n + a.lastHour, 0);
  const since = read.reduce<number | null>(
    (latest, { a }) =>
      a.since === null || latest === null
        ? (latest ?? a.since)
        : Math.max(latest, a.since),
    null,
  );
  const leads = read
    .flatMap(({ owner, a }) => a.leads.map((l) => ({ owner, l })))
    .sort((x, y) => (y.l.days.at(-1) ?? 0) - (x.l.days.at(-1) ?? 0))
    .slice(0, MAX_LEADS);
  return {
    as_of: whenOf(now),
    time_zone: zone,
    // When counting began: spend before it isn't here. Null before anything was heard.
    since: iso(since),
    basis: "estimate" as const,
    today_usd: usd(days.at(-1) ?? 0),
    days: daysOf(days),
    left_usd: left === null ? null : usd(left),
    runs_out_at:
      left === null || lastHour <= 0
        ? null
        : iso(now + (left / lastHour) * 3_600_000),
    unlimited_agents_count: read.reduce((n, { a }) => n + a.unlimited, 0),
    filling: read.filter(({ a }) => a.filling).map(({ owner }) => login(owner)),
    leads: leads.map(({ owner, l }) => ({
      agent: {
        login: login(owner) + "/" + l.login,
        id: l.accountId,
        type: "Bot" as const,
        html_url: origin + "/" + login(owner) + "/" + l.login,
      },
      today_usd: usd(l.days.at(-1) ?? 0),
      days: daysOf(l.days),
      left_usd: l.left === null ? null : usd(l.left),
    })),
    left_out: leftOut,
  };
}

/**
 * `GET /user/home/statuses?per_page=&cursor=`: the agents the person answers for, over every owner,
 * by when each last spoke, newest first; a live one that never has counts from when it was made, and a
 * retired one is there when it said something.
 * Every owner's list is in the same order, so one cursor resumes them all: a page is the newest of the
 * owners' own pages. Each agent is as GET /user/agents?sort=status answers it, without what it
 * reaches. An owner unread on one page is asked again on the next, from where that page ended. Calls:
 * the person's organizations (1), each owner's GET /agents/listing (≤ MAX_OWNERS, at once), then the
 * names of the owners and of who made the agents shown (1).
 */
export async function homeStatuses(deps: Deps, q: PageQuery) {
  const limit = limitOf(q);
  const after = keyOf(q, "agents") ?? null;
  if (after !== null && !/^\d+\.\d+$/.test(after))
    throw invalid("cursor isn't one this list gave");
  const { ids, past } = await ownersOf(deps);
  const answers = await Promise.allSettled(
    ids.map((id) =>
      Tenant.listing(
        deps.tenant,
        { tenantId: id },
        {
          sort: "status",
          incident: null,
          below: null,
          ready: false,
          creator: null,
          repo: null,
          after,
          limit,
        },
      ),
    ),
  );
  const { read, unread } = answered("home/statuses", ids, answers);
  const merged = read
    .flatMap(({ owner, a }) => a.agents.map((agent) => ({ owner, agent })))
    .sort((x, y) =>
      y.agent.saidAt === x.agent.saidAt
        ? y.agent.accountId - x.agent.accountId
        : y.agent.saidAt - x.agent.saidAt,
    );
  const shown = merged.slice(0, limit);
  const last = shown.at(-1)?.agent;
  const more = merged.length > limit || read.some(({ a }) => a.next !== null);
  const names = await namedByIds(deps.directory, [
    ...ids,
    ...past,
    ...shown.flatMap(({ agent }) => [
      ...(agent.creatorId === null ? [] : [agent.creatorId]),
      ...namedIn(agent),
    ]),
  ]);
  const login = (id: number): string =>
    names.accounts.get(id)?.login ?? String(id);
  return {
    as_of: whenOf(Date.now()),
    agents: shown.map(({ owner, agent }) =>
      listedShape(
        deps.origin,
        {
          login: login(owner),
          // The person comes first in `ids`; every other owner is an organization.
          type: owner === ids[0] ? "User" : "Organization",
        },
        agent,
        undefined,
        names,
      ),
    ),
    next:
      more && last !== undefined
        ? cursorOf("agents", String(last.saidAt) + "." + String(last.accountId))
        : null,
    left_out: leftOutOf(login, past, unread),
  };
}

/** What `home` answers. */
export type Home = Awaited<ReturnType<typeof home>>;
export type Stops = Home["stops"];
export type Spend = Home["spend"];
