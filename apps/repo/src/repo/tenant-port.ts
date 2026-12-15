// What the Repo Domain needs of its payer's Tenant, as one interface, so the shell's tests fake it
// with no namespace. Each call is one DO subrequest to `t<tenantId>` inside the repo Worker, made
// through plat-git's tenant-client with service claims repo mints (ports.ts). The shapes are the
// Tenant's own (tenant/reach, tenant/usage), so nothing is translated.
import type * as Ingest from "../tenant/ingest/ingest.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type * as Repo from "./repo.ts";

/** `POST /usage/reserve`'s answer, with its 403 `over-limit` as a value: a refusal the caller shows. */
type TenantReserved =
  | { readonly ok: true; readonly reservationId: string }
  | {
      readonly ok: false;
      readonly reason: "over-limit";
      readonly message: string;
    };

interface TenantPort {
  /** `GET /reach/role`: the principal's role here, capped by every link of its chain. */
  role(tenantId: Repo.AccountId, q: Reach.RoleQuery): Promise<Reach.RoleAnswer>;
  reserve(
    tenantId: Repo.AccountId,
    r: Usage.ReserveBody,
  ): Promise<TenantReserved>;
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
  /** `DELETE /directory/repos/:repoId`. 204 also when already gone. */
  unlist(tenantId: Repo.AccountId, repoId: number): Promise<void>;
  /**
   * `POST /reach/teams/which`: an org's team ids for at most 100 slugs (more is 422, never
   * truncated). An unknown slug is left out, so an owner set naming it stays unmet (fail closed).
   * merge/compute resolves CODEOWNERS' `org/team` entries through it.
   */
  teamIds(
    orgId: Repo.AccountId,
    slugs: readonly string[],
  ): Promise<Reach.TeamsWhichAnswer["teams"]>;
}

export type { TenantReserved as Reserved, TenantPort as Port };
