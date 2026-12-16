// A job's GITHUB_TOKEN on the API (docs/api/rate-limits.md): the front that received it asks here,
// once a request, whether its job still runs, and charges the request in the same call. auth does
// both for an account's credential; a job has no account, and only its repository knows if it's live.
import { HttpError } from "@githost/lib/http-error";
import type { Claims } from "@githost/lib/claims";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Repo from "../repo/repo.ts";
import * as CiJobRateSql from "./ci-job-rate-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** GitHub's GITHUB_TOKEN limit, an hour, each of core and graphql; the writes are an account's. */
const JOB_LIMITS = {
  perHour: 1000,
  writesPerMinute: 80,
  writesPerHour: 500,
} as const;

const HOUR_S = 3600;
const MINUTE_S = 60;

/** A request to charge, or one already served whose cost was known only at its end (`late`). */
interface JobCharge {
  readonly meter: Rate.Meter;
  readonly late: boolean;
}

function parseJobCharge(body: unknown): JobCharge {
  const contract = (): never => {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Expected {meter: {resource, cost, write, conditional}, late?}",
    });
  };
  if (typeof body !== "object" || body === null) return contract();
  const meter: unknown = Reflect.get(body, "meter");
  if (typeof meter !== "object" || meter === null) return contract();
  const resource: unknown = Reflect.get(meter, "resource");
  const cost: unknown = Reflect.get(meter, "cost");
  const write: unknown = Reflect.get(meter, "write");
  const conditional: unknown = Reflect.get(meter, "conditional");
  if (
    (resource !== "core" && resource !== "graphql") ||
    typeof cost !== "number" ||
    !Number.isSafeInteger(cost) ||
    cost < 0 ||
    typeof write !== "boolean" ||
    typeof conditional !== "boolean"
  )
    return contract();
  return {
    meter: { resource, cost, write, conditional },
    late: Reflect.get(body, "late") === true,
  };
}

/** The job's use at `nowS`, its hour and minute begun afresh where they've ended. */
function useOf(
  access: Repo.ContextAccess,
  jobId: number,
  nowS: number,
): CiJobRateSql.Val {
  const row = CiJobRateSql.select(access.context.sql, jobId);
  const hour =
    row !== undefined && row.reset > nowS
      ? row
      : {
          jobId,
          reset: nowS + HOUR_S,
          core: 0,
          graphql: 0,
          writes: 0,
          minuteReset: 0,
          minuteWrites: 0,
        };
  return hour.minuteReset > nowS
    ? hour
    : { ...hour, minuteReset: nowS + MINUTE_S, minuteWrites: 0 };
}

const bucket = (used: number, reset: number): Rate.Bucket => ({
  limit: JOB_LIMITS.perHour,
  used,
  remaining: Math.max(0, JOB_LIMITS.perHour - used),
  reset,
});

/**
 * Charge the job whose claims these are. 401 once it has ended, or a re-run replaced its attempt:
 * its token is no credential any more. A refused request changes nothing; a late charge is never
 * refused. Local SQL, in one transaction.
 */
function charge(
  access: Repo.ContextAccess,
  claims: Claims | undefined,
  { meter, late }: JobCharge,
  now: number,
): Rate.State {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (
      claims?.kind !== "job" ||
      claims.repoId !== context.entity.repoId ||
      CiRunsSql.jobLive(sql, claims.run, claims.job, claims.attempt) ===
        undefined
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Bad credentials",
      });
    const nowS = Math.floor(now / 1000);
    const use = useOf(access, claims.job, nowS);
    const state = (
      v: CiJobRateSql.Val,
      refused: Rate.State["refused"],
      retryAfter: number,
    ): Rate.State => ({
      core: bucket(v.core, v.reset),
      graphql: bucket(v.graphql, v.reset),
      web: { limit: 0, used: 0, remaining: 0, reset: v.reset },
      resource: meter.resource,
      refused,
      retryAfter,
    });
    const used = meter.resource === "graphql" ? use.graphql : use.core;
    if (!late) {
      // As an account's: a conditional request is free until it answers, yet refused once nothing
      // remains, and GET /rate_limit (free, not conditional) never is.
      if (
        meter.conditional
          ? used >= JOB_LIMITS.perHour
          : used + meter.cost > JOB_LIMITS.perHour
      )
        return state(use, "primary", use.reset - nowS);
      if (meter.write && use.minuteWrites >= JOB_LIMITS.writesPerMinute)
        return state(use, "secondary", use.minuteReset - nowS);
      if (meter.write && use.writes >= JOB_LIMITS.writesPerHour)
        return state(use, "secondary", use.reset - nowS);
    }
    const write = meter.write && !late ? 1 : 0;
    if (meter.cost === 0 && write === 0) return state(use, null, 0);
    const next: CiJobRateSql.Val = {
      ...use,
      core: use.core + (meter.resource === "graphql" ? 0 : meter.cost),
      graphql: use.graphql + (meter.resource === "graphql" ? meter.cost : 0),
      writes: use.writes + write,
      minuteWrites: use.minuteWrites + write,
    };
    CiJobRateSql.deleteEnded(sql, nowS);
    CiJobRateSql.upsert(sql, next);
    return state(next, null, 0);
  });
}

export type { JobCharge as Charge };
export { JOB_LIMITS, parseJobCharge as parse, charge };
