// The usage aspect's logic, run inside the payer's Tenant (ported from the gateway's plans aspect,
// re-keyed by ids). Every function is synchronous SQL with no await, so each call is atomic in the
// object: two pushes reserving at once are handled one after the other, never interleaved.
//
// What a plan limits (program design/tenant.md, "What usage carries"):
// - storage: everything kept for the payer's repositories, as Repo settles it, plus what's reserved.
//   Refusing starts at the limit times the grace factor.
// - repositories: counted at create (a reservation with `repo` set), exact, with no grace.
// - CI seconds a monthly period (UTC). Past the limit times grace, a new dispatch is refused; a
//   running one is never stopped.
// A limit's number is where warnings start (80%, 100%). `unlimited` never refuses or warns.
// Recorded for the operator, never limited: engine seconds per push.

import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError, type PlanLimit } from "@githost/lib/http-error";
import { RESTORE_WINDOW_DAYS } from "@githost/lib/versions";
import * as UsageSql from "./usage-sql.ts";
import type * as Usage from "./usage.ts";

/** A reservation not settled in this time is released (a dead push's room comes back). */
const RESERVATION_TTL_MS = 24 * 3600_000;
/** Settle, engine and charge ids are kept this long; a repeat (a retried message) arrives within days. */
const KEEP_MS = 45 * 24 * 3600_000;
/** Rows a prune removes per table per call. */
const PRUNE_PAGE = 100;
/** Repositories the storage refusal names. */
const LARGEST = 3;

/** Before Account's first `account/plan`, nothing is refused (self-host's default, with plans off). */
const NO_LIMITS: Usage.Limits = { unlimited: true, plan: "none" };

/**
 * The most repositories one account may own on this instance, whatever its plan, until a site
 * administrator raises it for that account (docs/using/limits.md). A deleted one stops counting
 * when it's deleted, and counts again if it's restored.
 */
const MAX_REPOSITORIES = 1_000;

const USES: readonly Usage.Use[] = [
  "push",
  "release-asset",
  "artifact",
  "cache-entry",
];

const REPOS_CHANGES: readonly number[] = [-1, 0, 1];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** A repository the refusal may name: its name now, under the account the refusal names, and its stored bytes. */
interface LargestRepo {
  readonly name: string;
  readonly bytes: number;
}

/** A CI notice to send through notify, once a period per level. */
interface CiNotice {
  readonly period: string;
  readonly level: 80 | 100;
}

/** Stored bytes that just crossed a level of the plan, as the notice says them. */
interface StorageCrossing {
  readonly level: 80 | 100;
  readonly used: number;
  readonly included: number;
  readonly plan: string;
}

/** What a CI charge did: the seconds applied (0 for a repeat), and the notice to send, if any. */
interface CiChargeResult {
  readonly applied: number;
  readonly notice: CiNotice | null;
}

// ---- periods and words ----

/** The usage period of `t`: its calendar month in UTC, "YYYY-MM". */
function periodOf(t: number): string {
  return new Date(t).toISOString().slice(0, 7);
}

/** The first instant of the month after `period`, in ms. */
function periodEnd(period: string): number {
  const [y, m] = period.split("-").map(Number);
  if (y === undefined || m === undefined)
    throw new Error("not a period: " + period);
  return Date.UTC(y, m, 1);
}

const monthName = (period: string): string =>
  MONTHS[Number(period.slice(5, 7)) - 1] ?? period;

const nextMonthDay = (period: string): string =>
  (MONTHS[new Date(periodEnd(period)).getUTCMonth()] ?? "") + " 1";

const pct = (used: number, of: number): number =>
  of > 0 ? Math.floor((used / of) * 100) : 100;

/** Where usage of `limit` is refused: the limit times the grace factor, rounded down. */
const refusedAt = (limit: number, grace: number): number =>
  Math.floor(limit * grace);

/** CI seconds as whole minutes, for people. */
const minutes = (seconds: number): number => Math.ceil(seconds / 60);

/** Bytes for people: "920 MB", "1.2 GB" (decimal units, as the plans are written). */
function formatBytes(n: number): string {
  if (n < 1e6) return String(Math.ceil(n / 1e3)) + " kB";
  if (n < 1e9) return (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + " MB";
  return (n / 1e9).toFixed(n < 1e10 ? 2 : 1).replace(/\.?0+$/, "") + " GB";
}

/** What the refusal calls a use: a push, or an upload. */
function useWords(use: Usage.Use): string {
  switch (use) {
    case "push":
      return "push";
    case "release-asset":
      return "release asset upload";
    case "artifact":
      return "artifact upload";
    case "cache-entry":
      return "cache entry upload";
  }
}

/**
 * "free space by deleting … (largest: a/b 600 MB, a/c 300 MB; a deleted one counts until …), or
 * upgrade". A deleted repository is kept to be restored, and counts while it is, so the words say
 * what does free its space.
 */
function freeSpace(largest: readonly LargestRepo[]): string {
  const big = largest
    .filter((r) => r.bytes > 0)
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, LARGEST);
  const list =
    big.length > 0
      ? "largest: " +
        big.map((r) => r.name + " " + formatBytes(r.bytes)).join(", ") +
        "; "
      : "";
  return (
    "free space by deleting releases, artifacts or caches you no longer need, or repositories (" +
    list +
    "a deleted one counts until it's deleted for good, in " +
    String(RESTORE_WINDOW_DAYS) +
    " days or when you do it sooner), or upgrade"
  );
}

/** The payer's limits when it has some. */
type Limited = Exclude<Usage.Limits, { readonly unlimited: true }>;

/** 403 `over-limit`: the sentence for people, and the same numbers for a program. */
function overLimit(
  limits: Limited,
  message: string,
  numbers: Pick<PlanLimit, "code" | "used" | "included" | "refusedAt">,
): HttpError {
  return new HttpError({
    status: 403,
    type: "over-limit",
    message,
    planLimit: {
      ...numbers,
      account: limits.account,
      plan: limits.plan,
      page: limits.page,
    },
  });
}

function contract(message: string): HttpError {
  return new HttpError({ status: 400, type: "contract", message });
}

// ---- limits and meters ----

/** The payer's limits: Account's last `account/plan`, or none before it. */
function limitsOf(sql: SqlStorage): Usage.Limits {
  return UsageSql.selectLimits(sql) ?? NO_LIMITS;
}

/** Apply Account's `account/plan`: the limits are in force from this transaction on. */
function setLimits(sql: SqlStorage, limits: Usage.Limits): Usage.Limits {
  return UsageSql.upsertLimits(sql, limits);
}

/** What the payer uses now, reservations included. */
interface Meters {
  readonly storageBytes: number;
  readonly reservedBytes: number;
  readonly repoCount: number;
  readonly reservedRepos: number;
  readonly ciSeconds: number;
  readonly engineSeconds: number;
  readonly period: string;
}

function metersOf(sql: SqlStorage, now: number): Meters {
  const totals = UsageSql.selectTotals(sql);
  const reserved = UsageSql.selectReserved(sql, now);
  const period = periodOf(now);
  const time = UsageSql.selectPeriod(sql, period);
  return {
    storageBytes: totals.storageBytes,
    reservedBytes: reserved.bytes,
    repoCount: totals.repoCount,
    reservedRepos: reserved.repos,
    ciSeconds: time.ciSeconds,
    engineSeconds: time.engineSeconds,
    period,
  };
}

const levelOf = (used: number, limit: number): 0 | 80 | 100 =>
  used >= limit ? 100 : used >= limit * 0.8 ? 80 : 0;

/** The payer's warnings: each limit it's past 80% or 100% of. None when unlimited. */
function warningsOf(limits: Usage.Limits, m: Meters): Usage.Warning[] {
  if (limits.unlimited) return [];
  const out: Usage.Warning[] = [];
  const meters = [
    ["storage", m.storageBytes + m.reservedBytes, limits.storageBytes],
    ["repos", m.repoCount + m.reservedRepos, limits.repoCount],
    ["ci", m.ciSeconds, limits.ciSeconds],
  ] as const;
  for (const [limit, used, of] of meters) {
    const level = levelOf(used, of);
    if (level !== 0) out.push({ limit, level });
  }
  return out;
}

/**
 * What a push says while the payer's stored bytes are past 80% of its plan; undefined below. What's
 * reserved is left out: a push of undeclared length holds far more than it stores.
 */
function storageNotice(limits: Usage.Limits, used: number): string | undefined {
  if (limits.unlimited || levelOf(used, limits.storageBytes) === 0)
    return undefined;
  return (
    "storage " +
    formatBytes(used) +
    " of " +
    formatBytes(limits.storageBytes) +
    " (" +
    String(pct(used, limits.storageBytes)) +
    "%) on the " +
    limits.label +
    " plan. Over " +
    formatBytes(refusedAt(limits.storageBytes, limits.grace)) +
    ", pushes and uploads are refused. Free space or upgrade: " +
    limits.page
  );
}

/** Apply Account's `account/caps`: the account's repository cap, from this transaction on. */
function setRepositoryCap(sql: SqlStorage, repositories: number): number {
  return UsageSql.upsertRepositoryCap(sql, repositories);
}

/** The account's repository cap on this instance: an administrator's, or the default. */
function repositoryCap(sql: SqlStorage): number {
  return UsageSql.selectRepositoryCap(sql) ?? MAX_REPOSITORIES;
}

// ---- reserve and settle ----

function checkReserve(body: Usage.ReserveBody): void {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  if (!Number.isSafeInteger(body.bytes) || body.bytes < 0)
    throw contract("bytes must be a non-negative integer");
  if (!USES.includes(body.use))
    throw contract("use must be one of " + USES.join(", "));
}

/**
 * Hold room for a push or an upload of `bytes` (and a repository's slot, with `repo`), or refuse
 * it: 403 `over-limit` with the readable text, naming the largest of `largest` (the payer's
 * repositories, from the directory and `largestRepos`).
 */
function reserve(
  sql: SqlStorage,
  body: Usage.ReserveBody,
  largest: readonly LargestRepo[],
  now: number,
): Usage.ReserveAnswer {
  checkReserve(body);
  UsageSql.deleteExpiredReservations(sql, now, PRUNE_PAGE);
  const limits = limitsOf(sql);
  const before = metersOf(sql, now);
  // The instance's own cap holds whatever the plan says, plans off included.
  if (body.repo === true) {
    const count = before.repoCount + before.reservedRepos;
    const cap = repositoryCap(sql);
    if (count >= cap)
      throw new HttpError({
        status: 422,
        type: "too_many_repositories",
        message:
          "This account owns " +
          String(count) +
          " repositories, as many as one account may on this githost. Delete one you no longer " +
          "need, or ask a site administrator to raise the limit for this account.",
      });
  }
  if (!limits.unlimited) {
    if (body.repo === true) {
      const count = before.repoCount + before.reservedRepos;
      if (count >= limits.repoCount)
        throw overLimit(
          limits,
          limits.account +
            " owns " +
            String(count) +
            " repositories, as many as the " +
            limits.label +
            " plan allows. Delete one you no longer need, or upgrade.",
          {
            code: "repositories_limit",
            used: count,
            included: limits.repoCount,
            refusedAt: limits.repoCount,
          },
        );
    }
    // A create's slot alone takes no storage, nor does a push that only deletes refs; anything else
    // is refused once storage is past where refusing starts, or when its bytes would take it past.
    if (body.deletes !== true && (body.repo !== true || body.bytes > 0)) {
      const used = before.storageBytes + before.reservedBytes;
      const at = refusedAt(limits.storageBytes, limits.grace);
      const numbers = {
        code: "storage_limit",
        used,
        included: limits.storageBytes,
        refusedAt: at,
      } as const;
      if (used >= at)
        throw overLimit(
          limits,
          limits.account +
            "'s storage is " +
            formatBytes(used) +
            " of the " +
            formatBytes(limits.storageBytes) +
            " the " +
            limits.label +
            " plan includes (" +
            String(pct(used, limits.storageBytes)) +
            "%), past " +
            formatBytes(at) +
            ", so pushes and uploads are refused. To push again, " +
            freeSpace(largest) +
            ". Nothing stored has been removed; clones, fetches and the API keep working.",
          numbers,
        );
      if (used + body.bytes > at)
        throw overLimit(
          limits,
          "This " +
            useWords(body.use) +
            " would add " +
            formatBytes(body.bytes) +
            " to " +
            limits.account +
            "'s " +
            formatBytes(used) +
            " of storage, past " +
            formatBytes(at) +
            ", where the " +
            limits.label +
            " plan (" +
            formatBytes(limits.storageBytes) +
            ") refuses new storage. To store it, " +
            freeSpace(largest) +
            ". Nothing of it was kept.",
          numbers,
        );
    }
  }
  const held = UsageSql.insertReservation(sql, {
    repoId: body.repoId,
    bytes: body.bytes,
    repo: body.repo === true,
    use: body.use,
    createdAt: now,
    expiresAt: now + RESERVATION_TTL_MS,
  });
  return {
    reservationId: "r" + String(held.reservationId),
    warnings: warningsOf(limits, metersOf(sql, now)),
    notice: storageNotice(limits, before.storageBytes),
  };
}

/** A reservation id's row key ("r12" → 12); undefined when it isn't one. */
function reservationKey(id: string): number | undefined {
  if (!/^r[1-9][0-9]{0,15}$/.test(id)) return undefined;
  const n = Number(id.slice(1));
  return Number.isSafeInteger(n) ? n : undefined;
}

function checkSettle(body: Usage.SettleBody): void {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  if (typeof body.id !== "string" || body.id === "" || body.id.length > 200)
    throw contract("id must be a non-empty string of at most 200 characters");
  if (!Number.isSafeInteger(body.bytes))
    throw contract("bytes must be an integer");
  if (body.repos !== undefined && !REPOS_CHANGES.includes(body.repos))
    throw contract("repos must be -1, 0 or 1");
}

/**
 * Apply a change to the counters, once by `id`: release the reservation (if any, and still held),
 * add `bytes` to storage and to the repository's, and count or release a repository's slot. With
 * `repos` left out, a reservation that held a slot counts it. A deleted repository's bytes stay
 * counted, since they're kept for a restore, until it's `gone`: then all it counted is released. Answers the notice to send when the
 * payer's stored bytes just crossed 80% or 100% of its plan: once a crossing, so again only after
 * they went back under.
 */
function settle(
  sql: SqlStorage,
  body: Usage.SettleBody,
  now: number,
): StorageCrossing | null {
  checkSettle(body);
  if (!UsageSql.insertApplied(sql, "settle", body.id, now)) return null;
  const key =
    body.reservationId === undefined
      ? undefined
      : reservationKey(body.reservationId);
  const held =
    key === undefined ? undefined : UsageSql.deleteReservation(sql, key);
  const repos = body.repos ?? (held !== undefined && held.repo === 1 ? 1 : 0);
  const before = UsageSql.selectTotals(sql).storageBytes;
  UsageSql.addRepoBytes(sql, body.repoId, body.bytes);
  const released =
    body.gone === true ? UsageSql.deleteRepoBytes(sql, body.repoId) : 0;
  const used = UsageSql.addTotals(
    sql,
    body.bytes - released,
    repos,
  ).storageBytes;
  const limits = limitsOf(sql);
  if (limits.unlimited) return null;
  const level = levelOf(used, limits.storageBytes);
  return level !== 0 && level > levelOf(before, limits.storageBytes)
    ? { level, used, included: limits.storageBytes, plan: limits.label }
    : null;
}

/** The payer's largest repositories by stored bytes, for the directory to name. */
function largestRepos(sql: SqlStorage): UsageSql.RepoBytesRow[] {
  return UsageSql.selectLargest(sql, LARGEST);
}

// ---- CI ----

/** May a new CI dispatch start? 403 `over-limit` past the period's limit times grace. */
function ciAdmit(
  sql: SqlStorage,
  body: Usage.CiAdmitBody,
  now: number,
): Usage.CiAdmitAnswer {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  return minutesAdmit(
    sql,
    {
      unit: "CI minutes",
      what: "new CI runs are",
      going: "Jobs already running finish",
    },
    now,
  );
}

/**
 * May an agent's container start: the same minutes as CI's (a container's time is charged to them),
 * refused alike past the period's limit times grace. A container running now is never stopped.
 */
function containerAdmit(sql: SqlStorage, now: number): Usage.CiAdmitAnswer {
  return minutesAdmit(
    sql,
    {
      unit: "minutes (agents' containers and CI)",
      what: "agents' containers and new CI runs are",
      going: "Agents already running finish their turn",
    },
    now,
  );
}

/** 403 `over-limit` past the period's minutes: `words.what` is refused until the next period. */
function minutesAdmit(
  sql: SqlStorage,
  words: {
    readonly unit: string;
    readonly what: string;
    readonly going: string;
  },
  now: number,
): Usage.CiAdmitAnswer {
  const limits = limitsOf(sql);
  const m = metersOf(sql, now);
  if (!limits.unlimited) {
    const at = refusedAt(limits.ciSeconds, limits.grace);
    if (m.ciSeconds >= at)
      throw overLimit(
        limits,
        limits.account +
          " has used " +
          String(minutes(m.ciSeconds)) +
          " " +
          words.unit +
          " in " +
          monthName(m.period) +
          ", past " +
          String(minutes(at)) +
          " (the " +
          limits.label +
          " plan includes " +
          String(minutes(limits.ciSeconds)) +
          "), so " +
          words.what +
          " refused until " +
          nextMonthDay(m.period) +
          " (UTC). Upgrade to run sooner. " +
          words.going +
          "; pushes, clones and the API keep working.",
        {
          code: "ci_minutes_limit",
          used: minutes(m.ciSeconds),
          included: minutes(limits.ciSeconds),
          refusedAt: minutes(at),
        },
      );
  }
  return { warnings: warningsOf(limits, m) };
}

const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/**
 * Apply a CI charge once by its key, in the period it was incurred. Returns the seconds applied,
 * and the notice to send if this period's seconds crossed 80% or 100% of the limit (once a period
 * each; only the highest new one is sent).
 */
function ciCharge(
  sql: SqlStorage,
  body: Usage.CiChargeBody,
  now: number,
): CiChargeResult {
  if (
    typeof body.chargeKey !== "string" ||
    body.chargeKey === "" ||
    body.chargeKey.length > 200
  )
    throw contract(
      "chargeKey must be a non-empty string of at most 200 characters",
    );
  if (typeof body.period !== "string" || !PERIOD.test(body.period))
    throw contract('period must be a month, "YYYY-MM"');
  if (!Number.isFinite(body.seconds) || body.seconds < 0)
    throw contract("seconds must be a non-negative number");
  const seconds = Math.ceil(body.seconds);
  let applied = 0;
  if (UsageSql.insertCharge(sql, body.chargeKey, body.period, seconds, now)) {
    if (seconds > 0) UsageSql.addCiSeconds(sql, body.period, seconds);
    applied = seconds;
  }
  UsageSql.pruneCharges(sql, now - KEEP_MS, PRUNE_PAGE);
  const limits = limitsOf(sql);
  if (limits.unlimited) return { applied, notice: null };
  const period = periodOf(now);
  const level = levelOf(
    UsageSql.selectPeriod(sql, period).ciSeconds,
    limits.ciSeconds,
  );
  if (level === 0) return { applied, notice: null };
  // Both levels are recorded; only the highest new one is sent.
  const levels: readonly (80 | 100)[] = [80, 100];
  const fresh = levels.filter(
    (l) => l <= level && UsageSql.insertNotice(sql, period, l, now),
  );
  const top = fresh[fresh.length - 1];
  return { applied, notice: top === undefined ? null : { period, level: top } };
}

// ---- engine ----

/** Record a push's engine seconds, once by `id`, in this period. For the operator; never limited. */
function recordEngine(
  sql: SqlStorage,
  body: Usage.EngineBody,
  now: number,
): void {
  if (typeof body.id !== "string" || body.id === "" || body.id.length > 200)
    throw contract("id must be a non-empty string of at most 200 characters");
  if (!Number.isFinite(body.seconds) || body.seconds < 0)
    throw contract("seconds must be a non-negative number");
  if (!UsageSql.insertApplied(sql, "engine", body.id, now)) return;
  const seconds = Math.ceil(body.seconds);
  if (seconds > 0) UsageSql.addEngineSeconds(sql, periodOf(now), seconds);
}

// ---- the answer, and retention ----

/** Limits, this period's counters and the warnings (Account's billing, the owners' page). */
function usage(sql: SqlStorage, now: number): Usage.UsageAnswer {
  const limits = limitsOf(sql);
  const m = metersOf(sql, now);
  return {
    limits,
    usage: {
      storageBytes: m.storageBytes,
      reservedBytes: m.reservedBytes,
      repoCount: m.repoCount,
      ciSeconds: m.ciSeconds,
      period: m.period,
      engineSeconds: m.engineSeconds,
    },
    warnings: warningsOf(limits, m),
  };
}

/** `retention/prune`'s part: expired reservations, and ids past the keep, a bounded page each. */
function prune(sql: SqlStorage, now: number): void {
  UsageSql.deleteExpiredReservations(sql, now, PRUNE_PAGE);
  UsageSql.pruneApplied(sql, now - KEEP_MS, PRUNE_PAGE);
  UsageSql.pruneCharges(sql, now - KEEP_MS, PRUNE_PAGE);
}

export type { LargestRepo, CiNotice, CiChargeResult, StorageCrossing };
export {
  MAX_REPOSITORIES,
  USES,
  repositoryCap,
  setRepositoryCap,
  RESERVATION_TTL_MS,
  KEEP_MS,
  periodOf,
  formatBytes,
  limitsOf,
  setLimits,
  reserve,
  settle,
  largestRepos,
  ciAdmit,
  containerAdmit,
  ciCharge,
  recordEngine,
  usage,
  prune,
};
