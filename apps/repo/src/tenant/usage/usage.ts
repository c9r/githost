// The usage aspect's contract: the payer's limits and counters (program design/tenant.md, "What
// usage carries"). Every repository a payer pays for, its agents' included, is in the payer's
// Tenant, so admission is local and exact: Repo reserves before accepting a push or an upload, in
// one transaction that serializes the payer's concurrent pushes, and settles when it's done.
// Limits arrive on Account's stream (`account/plan`). Account reads usage from here for billing.

/** A plan's limits, or none at all (self-host's default, with plans off). */
type Limits =
  | { readonly unlimited: true; readonly plan: string }
  | {
      readonly unlimited: false;
      readonly plan: string;
      /** The plan's name for people ("Free"). */
      readonly label: string;
      /** The payer's login, and its plan page whole: what a refusal and a warning name. */
      readonly account: string;
      readonly page: string;
      /** A refusal starts at limit × grace (PLANS.grace, 1.1 by default). */
      readonly grace: number;
      readonly storageBytes: number;
      readonly repoCount: number;
      /** CI compute, per monthly period. */
      readonly ciSeconds: number;
    };

/** What the bytes are for: the refusal names it. */
type Use = "push" | "release-asset" | "artifact" | "cache-entry";

/** A warning in an answer, at 80% and 100% of a limit. */
interface Warning {
  readonly limit: "storage" | "repos" | "ci";
  readonly level: 80 | 100;
}

interface ReserveBody {
  readonly repoId: number;
  readonly bytes: number;
  readonly use: Use;
  /** Also take a repository's slot (a create, or a transfer in). */
  readonly repo?: boolean | undefined;
  /**
   * A push that only deletes refs: never refused for storage, since it adds none and is one way to
   * free some. Whatever it stores all the same is reserved like any other bytes.
   */
  readonly deletes?: boolean | undefined;
  /**
   * A create by someone other than the owner (an org's member making a repository in it): the
   * Tenant refuses, 403 `forbidden`, unless they may create here. Absent: the owner's own create.
   */
  readonly creator?: number | undefined;
  /**
   * A create by the owner's own agent: refused unless its grant, held here at its home, and
   * the people in its chain let it make repositories (ReachOps.requireMayMake).
   */
  readonly agent?: MakingAgent | undefined;
}

/** An owner's agent making a repository: its account, and the grant version its seal names. */
interface MakingAgent {
  readonly id: number;
  readonly grantVersion: number | null;
  /** Its chain: each person in it must be one who may create here. */
  readonly chain: readonly number[];
}

/** 403 `over-limit` refuses, with the readable text (it names the largest repositories). */
interface ReserveAnswer {
  readonly reservationId: string;
  readonly warnings: readonly Warning[];
  /** What a push says while the payer's stored bytes are past 80% of its plan, whole. */
  readonly notice?: string | undefined;
}

/** A change to the counters, idempotent by `id`: a reservation settled, a repack, a create, a delete (uncount). */
interface SettleBody {
  readonly repoId: number;
  /** The reservation or the event that makes a repeat a no-op. */
  readonly id: string;
  readonly reservationId?: string | undefined;
  /** The repository's size change (negative: an uncount). */
  readonly bytes: number;
  /** -1 releases the repository's slot (a delete, a transfer out). Its bytes still count. */
  readonly repos?: -1 | 0 | 1 | undefined;
  /** The repository is gone from here (a purge, a transfer out): all it still counts goes too. */
  readonly gone?: true | undefined;
}

/** May a new CI dispatch start? A running one is never stopped. 403 `over-limit` refuses. */
interface CiAdmitBody {
  readonly repoId: number;
}

interface CiAdmitAnswer {
  readonly warnings: readonly Warning[];
}

/** A CI charge, applied once per key, in the monthly period it was incurred ("2026-12"). */
interface CiChargeBody {
  readonly chargeKey: string;
  readonly period: string;
  readonly seconds: number;
}

/** Engine time per push, recorded for the operator, never limited. */
interface EngineBody {
  readonly id: string;
  readonly seconds: number;
}

interface Counters {
  readonly storageBytes: number;
  readonly reservedBytes: number;
  readonly repoCount: number;
  /** This period's CI seconds. */
  readonly ciSeconds: number;
  readonly period: string;
  readonly engineSeconds: number;
}

interface UsageAnswer {
  readonly limits: Limits;
  readonly usage: Counters;
  readonly warnings: readonly Warning[];
}

export type {
  Limits,
  Use,
  Warning,
  ReserveBody,
  MakingAgent,
  ReserveAnswer,
  SettleBody,
  CiAdmitBody,
  CiAdmitAnswer,
  CiChargeBody,
  EngineBody,
  Counters,
  UsageAnswer,
};
