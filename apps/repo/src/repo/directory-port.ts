// What the Repo Domain writes in D1's directory (program design/directory.md): repo is the single
// writer of `directory.repos`. One interface, so the shell codes against it while the directory
// module moves from the gateway (apps/gateway/src/directory/repos-d1.ts). Each call is one D1
// subrequest, and each is idempotent: a second call changes nothing and doesn't error. One read,
// for merge/compute: CODEOWNERS' names to ids (@githost/directory/read, plat-fetch).

import type * as DirectoryRead from "@githost/directory/read";

/** The most names one `codeOwners` call takes (the directory's MAX_LOOKUP). */
const MAX_OWNER_NAMES = 100;

/** What `codeOwners` found: the repository owner, and each name found, lowercased, to its id. */
interface DirectoryCodeOwners {
  /** The repository's owner by id: its login (to tell its `org/team` names) and whether it's an org. */
  readonly owner: {
    readonly login: string;
    readonly organization: boolean;
  } | null;
  /** `login` names to accounts, `owner/name` names to owned agents, retired ones too (a login is never freed). */
  readonly ids: ReadonlyMap<string, number>;
}

/** What claiming a repository's wiki found (packages/directory claimWiki). */
type DirectoryWikiClaim =
  | { readonly claimed: { readonly id: number; readonly name: string } }
  /** It has one already, as the directory holds it. */
  | {
      readonly held: {
        readonly id: number;
        readonly state: "pending" | "ready" | "deleting" | "deleted";
      };
    }
  /** The repository isn't ready in the directory (being made, or deleted). */
  | { readonly notReady: true }
  /** `<name>.wiki` is an ordinary repository's, made before the suffix was refused. */
  | { readonly taken: true };

interface DirectoryPort {
  /**
   * Claim repository `parentId`'s wiki (packages/directory claimWiki): a row `<name>.wiki`, pending
   * until `settle`. One D1 call, or two when it has one already (read).
   */
  claimWiki(parentId: number): Promise<DirectoryWikiClaim>;
  /** A claimed row's object is set up: pending becomes ready (packages/directory settleRepo). */
  settle(repoId: number): Promise<void>;
  /** Repository `parentId`'s wiki's id, or null (packages/directory wikiOf). One D1 call. */
  wikiOf(parentId: number): Promise<number | null>;
  /**
   * Which of `ids` (at most 100, the directory's MAX_LOOKUP) are repositories that are there: ready, not
   * deleted or being made (packages/directory reposByIds). One D1 call.
   */
  liveRepos(ids: readonly number[]): Promise<ReadonlySet<number>>;
  /**
   * The row, and its wiki's, move from ready to deleted (packages/directory markDeleted): hidden from every read but
   * its owner's deleted list, its name held until `release` or `restore`. `deletedBy`: who deleted
   * it (the deletion row's), which the restore page names; null for no one.
   */
  markDeleted(repoId: number, deletedBy: number | null): Promise<void>;
  /** A restore: deleted back to ready under its name, its wiki with it (packages/directory restoreRepo). */
  restore(repoId: number): Promise<void>;
  /** Delete the repository's rows by id, and its wiki's, freeing both names. A newer repository under the name is untouched. */
  release(repoId: number): Promise<void>;
  /**
   * A transfer: the row's owner and payer, with a redirect from the old owner's name (packages/
   * directory moveRepo). "taken" when the new owner has a repository by this name, "stale" when it
   * isn't a live account; nothing is written then. A repeated call changes nothing.
   */
  move(
    repoId: number,
    ownerId: number,
    tenantId: number,
  ): Promise<"moved" | "taken" | "stale">;
  /**
   * A rename: the row's name, and a redirect from the old one (packages/directory renameRepo).
   * "taken" when the owner has another repository by that name; a repeated call changes nothing.
   */
  rename(repoId: number, name: string): Promise<"renamed" | "taken">;
  /**
   * CODEOWNERS' names (at most MAX_OWNER_NAMES) and the repository's owner, in one D1 batch:
   * accounts by login (a renamed login follows its redirect), agents by `owner/name`, and the
   * owner by id. A name not found is left out, so its owner set stays unmet (fail closed).
   */
  codeOwners(
    ownerId: number,
    names: readonly string[],
  ): Promise<DirectoryCodeOwners>;
  /**
   * The owner's imported identities (placeholder agents) among bare `names`, by name lowercased, in
   * one D1 query, at most MAX_OWNER_NAMES names (@githost/directory/read placeholdersByNames). Only
   * placeholders, never a real agent of the name: what an import credits an old author to.
   */
  placeholders(
    ownerId: number,
    names: readonly string[],
  ): Promise<ReadonlyMap<string, number>>;
  /**
   * Logins by account id (a person's or an organization's login, an agent's `owner/name`), in one
   * D1 batch: what a commit's git identity names (MergePath's squash author). An id not found is
   * left out.
   */
  logins(ids: readonly number[]): Promise<ReadonlyMap<number, string>>;
  /**
   * Ids by login, the other way (a person's or an organization's login, a renamed one through its
   * redirect, an agent's `owner/name`), lowercased, in one D1 batch (the directory's MAX_LOOKUP a query): a
   * restore's people. Logins not found are left out, and so are retired agents unless asked for.
   */
  ids(
    logins: readonly string[],
    /** "retired-too" for naming who acted (a restore's history), never for who may act. */
    agents?: "live" | "retired-too",
  ): Promise<ReadonlyMap<string, number>>;
  /**
   * Which of `ids` (at most the directory's MAX_NAMED) are revoked or retired, people and agents
   * alike, in one D1 batch: whom a decision mustn't be asked of or handed to. An id not found is
   * left out (the Tenant's reach answers whether it exists here).
   */
  ended(ids: readonly number[]): Promise<ReadonlySet<number>>;
  /**
   * Which of `names` (at most RETIRE_NAMES) any of `ownerIds` has a repository by, lowercased: a
   * retire hand-back's free name. One read.
   */
  takenNames(
    ownerIds: readonly number[],
    names: readonly string[],
  ): Promise<ReadonlySet<string>>;
  /**
   * The site administrators' ids, the first hundred by login, and `ownerId`'s login (null when it
   * isn't found), in one D1 batch: who hears that a repository's database is filling, and its name.
   */
  /**
   * Whom an agent's ask goes to, and where: `saverId` when that's a live person (who saved a key of the name), the
   * people who answer for `agentId` as the directory says now, nearest first, at most `max` (@githost/directory/read
   * peopleAbove), and `ownerId`'s login (null when it isn't found), in one D1 batch. Repo's key asks.
   */
  askHearers(
    ownerId: number,
    agentId: number,
    max: number,
    saverId: number | null,
  ): Promise<{
    readonly owner: string | null;
    readonly saver: DirectoryRead.PersonAbove | null;
    readonly people: readonly DirectoryRead.PersonAbove[];
  }>;
  siteAdmins(ownerId: number): Promise<{
    readonly owner: string | null;
    readonly ids: readonly number[];
  }>;
}

export type {
  DirectoryWikiClaim as WikiClaim,
  DirectoryPort as Port,
  DirectoryCodeOwners as CodeOwners,
};
export { MAX_OWNER_NAMES };
