// The directory aspect's contract: the Tenant's copies of its repositories and accounts, built
// only from the owners' streams (ingest), and the listings and search over them. Principals are
// account ids; a login is display only, and lives here, updated by Account's rename.

type Visibility = "public" | "private" | "internal";

/** Bots are agents: they live in their owner's Tenant. */
type AccountKind = "User" | "Organization" | "Bot";

/** A repository as a listing shows it. */
interface RepoEntry {
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly visibility: Visibility;
}

/** An account the Tenant knows: its own, its agents', its members', and its grantees'. */
interface AccountEntry {
  readonly accountId: number;
  readonly login: string;
  readonly kind: AccountKind;
  readonly name: string;
  readonly ownerId: number | null;
}

/** Repositories by repoId ascending, after `after` (exclusive). */
interface ListReposQuery {
  readonly after: number;
  /** 1–100. */
  readonly limit: number;
}

interface ListReposAnswer {
  readonly repos: readonly RepoEntry[];
  readonly next: number | null;
}

const MAX_LIST_REPOS = 100;

interface ByNameBody {
  /** At most 100 repository names, without the owner. */
  readonly names: readonly string[];
}

interface ByNameAnswer {
  readonly repos: readonly RepoEntry[];
}

interface SearchQuery {
  readonly q: string;
  readonly cursor: string | null;
  readonly limit: number;
}

interface SearchAnswer {
  readonly repos: readonly RepoEntry[];
  readonly cursor: string | null;
}

/** `POST /directory/accounts/which`: at most 100 account ids. */
interface AccountsBody {
  readonly ids: readonly number[];
}

/** The ids known here; an unknown id is left out. */
interface AccountsAnswer {
  readonly accounts: readonly AccountEntry[];
}

export type {
  AccountsBody,
  AccountsAnswer,
  Visibility,
  AccountKind,
  RepoEntry,
  AccountEntry,
  ListReposQuery,
  ListReposAnswer,
  ByNameBody,
  ByNameAnswer,
  SearchQuery,
  SearchAnswer,
};
export { MAX_LIST_REPOS };
