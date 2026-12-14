// The directory's shared types: who a request acts as, and accounts as the directory lists them.
// The directory itself is D1 (src/directory/*-d1.ts, program projects/platform/notebooks/
// registry-design.md).

export type { AccountItem, AccountRef, AccountType } from "./accounts-d1";

export type Role = "reader" | "writer";

export type Kind = "agent" | "user" | "admin";

export interface Principal {
  name: string;
  kind: Kind;
  /** Administrators: `$ACCEPTANCE_TOKEN`, and humans created with `admin: true`. */
  admin: boolean;
}

export type WriterSpec = string | { name: string; refs?: string[] | null };

export interface PrincipalItem {
  name: string;
  kind: string;
  admin: boolean;
  revoked: boolean;
  createdAt: number;
  /** Repositories shared with the caller (GET /api/agents); absent from a site administrator's list. */
  repos?: { name: string; role: Role }[];
  /** `repos` was cut: more are shared than it lists (open the principal, or its profile, for them). */
  reposMore?: boolean;
  /**
   * How many repositories it reaches, as its home tenant last counted them (account_reach): a site
   * administrator's list only, and absent until its home has counted.
   */
  reposCount?: number | undefined;
}
