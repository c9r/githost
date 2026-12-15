// What the Repo Domain needs of its payer's Tenant (program design/tenant.md, "Routes"), as one
// interface, so the shell codes against it while plat-git's tenant-client.ts is written. Every call
// is one DO subrequest to `t<tenantId>`, inside the repo Worker, with service claims minted by repo.
// When tenant-client lands, `tenantPort` delegates to it and this file keeps only the interface.
import type * as Repo from "./repo.ts";

/** GET /reach/role: the principal's role on this repository by the Tenant's facts. */
interface TenantRole {
  readonly role: Repo.Permission | null;
  readonly epoch: number;
}

/** POST /usage/reserve. */
interface TenantReserve {
  readonly repoId: number;
  /** Bytes to hold, or a repository's slot when `repo` is set. */
  readonly bytes: number;
  readonly repo?: boolean | undefined;
}

type TenantReserved =
  | { readonly ok: true; readonly reservationId: string }
  | {
      readonly ok: false;
      readonly reason: "over-limit";
      readonly message: string;
    };

/** POST /usage/settle: a reservation's actual bytes, or a counter change, idempotent by id. */
interface TenantSettle {
  readonly repoId: number;
  /** The reservation or event id that makes a repeat a no-op. */
  readonly id: string;
  readonly reservationId?: string | undefined;
  /** Bytes now counted for this change (negative: an uncount). */
  readonly bytes: number;
  /** -1: the repository's slot is released (a delete or a transfer out). */
  readonly repos?: -1 | 0 | 1 | undefined;
}

interface TenantPort {
  role(
    tenantId: Repo.AccountId,
    repoId: number,
    accountId: Repo.AccountId,
  ): Promise<TenantRole>;
  reserve(tenantId: Repo.AccountId, r: TenantReserve): Promise<TenantReserved>;
  settle(tenantId: Repo.AccountId, s: TenantSettle): Promise<void>;
  unlist(tenantId: Repo.AccountId, repoId: number): Promise<void>;
}

export type {
  TenantRole as Role,
  TenantReserve as Reserve,
  TenantReserved as Reserved,
  TenantSettle as Settle,
  TenantPort as Port,
};
