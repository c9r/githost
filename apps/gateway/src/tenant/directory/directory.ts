// The directory aspect's types (backend-types): the Tenant's copies of its repositories and
// accounts. Logins and owners are lowercased.
import type { Kind as TenantKind } from "../tenant";

/** A repository in a Tenant. */
interface DirectoryRepoRef {
  readonly tenantId: number;
  readonly repoId: number;
}

/** What the Tenant keeps of a repository. */
interface DirectoryRepoDef extends DirectoryRepoRef {
  readonly name: string;
  readonly owner: string;
  readonly visibility: DirectoryVisibility;
}

/** A repository's visibility. */
type DirectoryVisibility = "public" | "private" | "internal";

/** An account in a Tenant: its own, or one of its Bots. */
interface DirectoryAccountRef {
  readonly tenantId: number;
  readonly login: string;
}

/** What the Tenant keeps of an account. */
interface DirectoryAccountDef extends DirectoryAccountRef {
  readonly accountId: number;
  readonly kind: DirectoryAccountKind;
  /** For a Bot, the User that owns it. */
  readonly botOwner: string | null;
}

/** The kind of an account the Tenant keeps. */
type DirectoryAccountKind = TenantKind | "Bot";

export type {
  DirectoryRepoRef as RepoRef,
  DirectoryRepoDef as RepoDef,
  DirectoryVisibility as Visibility,
  DirectoryAccountRef as AccountRef,
  DirectoryAccountDef as AccountDef,
  DirectoryAccountKind as AccountKind,
};
