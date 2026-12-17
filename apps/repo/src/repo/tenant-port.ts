// What the Repo Domain needs of its payer's Tenant, as one interface, so the shell's tests fake it
// with no namespace. Each call is one DO subrequest to `t<tenantId>` inside the repo Worker, made
// through plat-git's tenant-client with service claims repo mints (ports.ts). The shapes are the
// Tenant's own (tenant/reach, tenant/usage), so nothing is translated.
import type * as Audit from "@githost/lib/audit";
import type { PlanLimit } from "@githost/lib/http-error";
import type * as Ingest from "../tenant/ingest/ingest.ts";
import type * as IssueTypes from "../tenant/issue-types/issue-types.ts";
import type * as Places from "../tenant/places/places.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Status from "../tenant/status/status.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type * as Repo from "./repo.ts";

/** `POST /usage/reserve`'s answer, with its 403 `over-limit` as a value: a refusal the caller shows. */
type TenantReserved =
  | {
      readonly ok: true;
      readonly reservationId: string;
      /** What a push says when the payer's storage is past 80% of its plan. */
      readonly notice?: string | undefined;
    }
  | TenantOverLimit;

/** The payer's plan said no: its words, and the numbers behind them for the API's `plan_limit`. */
interface TenantOverLimit {
  readonly ok: false;
  readonly reason: "over-limit";
  readonly message: string;
  readonly limit?: PlanLimit | undefined;
}

/** `POST /usage/ci/admit`'s answer, with its 403 `over-limit` as a value. */
type TenantAdmitted = { readonly ok: true } | TenantOverLimit;

interface TenantPort {
  /** `GET /reach/role`: the principal's role here, capped by every link of its chain. */
  role(tenantId: Repo.AccountId, q: Reach.RoleQuery): Promise<Reach.RoleAnswer>;
  /**
   * `POST /reach/roles`: each (repository, account) pair's role, a public repository counting as
   * read; a pair with none is left out. ≤ MAX_ROLES_REPOS × MAX_ROLES_ACCOUNTS, else 422.
   */
  roles(
    tenantId: Repo.AccountId,
    body: Reach.RolesBody,
  ): Promise<Reach.RolesAnswer>;
  /**
   * `GET /reach/grants/:accountId` at the agent's home: its grant and version. Rejects with 404
   * `not-found` when the home holds none (the caller refuses the agent: closed).
   */
  grant(
    homeId: Repo.AccountId,
    accountId: Repo.AccountId,
  ): Promise<Reach.GrantAnswer>;
  reserve(
    tenantId: Repo.AccountId,
    r: Usage.ReserveBody,
  ): Promise<TenantReserved>;
  /**
   * `POST /usage/ci/admit`: may this repository start CI now? A payer over its CI minutes is a
   * refusal the run shows (`over-limit`), never an error.
   */
  admitCi(
    tenantId: Repo.AccountId,
    body: Usage.CiAdmitBody,
  ): Promise<TenantAdmitted>;
  /** `POST /places`: the jobs that hold a place and those that want one; which may start. */
  places(tenantId: Repo.AccountId, body: Places.Ask): Promise<Places.Answer>;
  /**
   * `POST /usage/ci/charge`: a finished run attempt's CI seconds, applied once by its key. The
   * Tenant records the 80% and 100% notices when the charge crosses them.
   */
  chargeCi(tenantId: Repo.AccountId, body: Usage.CiChargeBody): Promise<void>;
  /**
   * `GET /usage`: the payer's limits, counters and warnings. Repo's view reads it for an
   * administrator only, so the header can say the owner is near or past a plan's limit.
   */
  usage(tenantId: Repo.AccountId): Promise<Usage.UsageAnswer>;
  /** Idempotent by `s.id`. */
  settle(tenantId: Repo.AccountId, s: Usage.SettleBody): Promise<void>;
  /**
   * `POST /replication/deliver`: a batch of this repository's stream (replication-ops.ts). 410
   * `stream-superseded` for an epoch the Tenant has moved past; 404 when the Tenant is gone.
   */
  deliver(
    tenantId: Repo.AccountId,
    body: Ingest.DeliverBody,
  ): Promise<Ingest.DeliverAnswer>;
  /**
   * `DELETE /statuses/:id` at the agent's home: its status, which named an issue here, is removed by
   * someone this repository lets delete comments. Nothing where the home has no such status.
   */
  removeStatus(
    homeId: Repo.AccountId,
    statusId: number,
    body: Status.RemovedFrom,
  ): Promise<void>;
  /**
   * `PUT /statuses/:id/answered` at the agent's home: the answer this repository holds to one of the
   * status's guesses, or none any more. Nothing where the home has no such status, or doesn't take
   * this repository's word for it.
   */
  markAnswered(
    homeId: Repo.AccountId,
    statusId: number,
    body: Status.AnsweredFrom,
  ): Promise<void>;
  /** `DELETE /directory/repos/:repoId`, with the act that purged it. 204 also when already gone. */
  unlist(
    tenantId: Repo.AccountId,
    repoId: number,
    cause: Audit.Cause | null,
  ): Promise<void>;
  /** `POST /audit/copies`: entries of this repository's audit log, kept once however often sent. */
  audit(tenantId: Repo.AccountId, body: Audit.CopiesBody): Promise<void>;
  /**
   * `POST /reach/teams/which`: an org's team ids for at most 100 slugs (more is 422, never
   * truncated). An unknown slug is left out, so an owner set naming it stays unmet (fail closed).
   * merge/compute resolves CODEOWNERS' `org/team` entries through it.
   */
  teamIds(
    orgId: Repo.AccountId,
    slugs: readonly string[],
  ): Promise<Reach.TeamsWhichAnswer["teams"]>;
  /**
   * `POST /reach/teams/expand`: whom at most MAX_MENTION_TEAMS of an org's teams hold between them,
   * as they stand, the page past account `after` (0: the first), in one call, for a writer who is
   * the org's member (none for anyone else). An unknown slug is left out. Notify's team mentions.
   */
  expandTeams(
    orgId: Repo.AccountId,
    slugs: readonly string[],
    actorId: Repo.AccountId,
    after: number,
  ): Promise<Reach.TeamsExpandAnswer>;
  /** `POST /reach/members/which`: whether this account is an owner of the organization, as it stands. */
  owns(orgId: Repo.AccountId, accountId: Repo.AccountId): Promise<boolean>;
  /** `GET /issue-types`: the owner's issue types (GitHub's: an organization's; [] for a person). */
  issueTypes(tenantId: Repo.AccountId): Promise<IssueTypes.Val[]>;
}

export type {
  TenantReserved as Reserved,
  TenantAdmitted as Admitted,
  TenantOverLimit as OverLimit,
  TenantPort as Port,
};
