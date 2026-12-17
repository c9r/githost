// Codespaces secrets as the pages read and write them (program projects/keys/notebooks/codespace-secrets.md):
// GitHub's, at a person's, an organization's and a repository's level, and githost's one addition, "where
// it may go". A value goes from a form to put() and nowhere else: no answer here carries one, and a form
// refused is shown again without it.
//
// One level, three owners. A repository's go through its Repo, which decides who may (1 call). A person's or
// an organization's go through auth, which decides and signs a claim, then that account's keys object (2).
// Repositories a secret is selected for are named from the directory in one batch (1).
import * as CodespacesAuth from "@githost/auth/codespaces-client";
import { reads, reposByIds, reposByNames } from "@githost/directory/read";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import type { Services } from "./services/request";

/** Whose secrets: a person's own, an organization's, or a repository's. */
export type Level =
  | {
      readonly kind: "user";
      readonly accountId: number;
      readonly login: string;
    }
  | {
      readonly kind: "organization";
      readonly accountId: number;
      readonly login: string;
    }
  | {
      readonly kind: "repository";
      readonly repoId: number;
      readonly name: string;
    };

/** One secret as a page shows it: never its value. */
export interface Secret {
  readonly name: string;
  readonly updatedAt: number;
  /** Which repositories it's for, at a person's or an organization's level; a repository's own is "all". */
  readonly visibility: Codespaces.Visibility;
  /** Where it may go; undefined: GitHub's own, its value in the environment. */
  readonly place: KeyPlace.Place | undefined;
}

/** A page of a level's secrets. */
export interface SecretPage {
  readonly totalCount: number;
  readonly secrets: readonly Secret[];
}

/** The most a level keeps (GitHub's 100): one page shows them all. */
export const SECRETS_LISTED = 100;

/** Names only a site administrator sets, at a person's own account (a repository keeps neither). */
export const SUBSCRIPTION_NAMES: readonly string[] = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "REMOTE_CONTROL_CREDENTIALS_JSON",
];
/** The claude.ai login Remote Control runs on: held by one start at a time, and refreshed in place. */
export const LOGIN_NAME = "REMOTE_CONTROL_CREDENTIALS_JSON";

const secretOf = (v: Codespaces.SecretVal): Secret => ({
  name: v.name,
  updatedAt: v.updatedAt,
  visibility: v.visibility,
  place: v.place ?? undefined,
});

/** Calls at an account's level: auth's decision and claim, then its keys object (2). */
async function onAccount<T>(
  s: Services,
  level: Extract<Level, { kind: "user" | "organization" }>,
  claim: { readonly write: boolean; readonly name?: string },
  what: string,
  f: (
    keys: CodespacesClient.Access,
    scope: Codespaces.Scope,
    by: number,
  ) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  const claimed = await s.withSeal((on) => {
    s.budget.spend("auth codespaces claim");
    return CodespacesAuth.claim(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: level.accountId },
      claim,
    );
  });
  s.budget.spend(what);
  return f(
    { KeysDomain: e.KeysDomain, token: claimed.token },
    { kind: "account", accountId: level.accountId },
    claimed.by,
  );
}

type RepoAccess = Parameters<typeof CodespacesRepo.list>[0];

/** Calls at a repository's level, on its Repo with the viewer's seal (1). */
async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: RepoAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** The level's secrets, all of them (a level keeps at most 100). */
export async function listSecrets(
  s: Services,
  level: Level,
): Promise<SecretPage> {
  const r =
    level.kind === "repository"
      ? await onRepo(s, "repo codespaces secrets", (a) =>
          CodespacesRepo.list(a, level.repoId, SECRETS_LISTED, 0),
        )
      : await onAccount(
          s,
          level,
          { write: false },
          "keys codespaces secrets",
          (k, scope) => CodespacesClient.list(k, scope, SECRETS_LISTED, 0),
        );
  return { totalCount: r.totalCount, secrets: r.secrets.map(secretOf) };
}

/** What a save changes. `value` absent: kept. `place` null: cleared; absent: kept. */
export interface SecretChange {
  readonly value?: string;
  readonly place?: KeyPlace.Place | null;
  readonly visibility?: Codespaces.Visibility;
  /** At a person's or an organization's level: the repositories it's for, by id. */
  readonly selected?: readonly number[];
}

/** Set a secret, new or not (1 at a repository's level, 2 at an account's). Whether it was new. */
export async function putSecret(
  s: Services,
  level: Level,
  name: string,
  change: SecretChange,
): Promise<boolean> {
  if (level.kind === "repository") {
    const body: CodespacesRepo.Put = {
      ...(change.value === undefined ? {} : { value: change.value }),
      ...(change.place === undefined ? {} : { where: change.place }),
    };
    return (
      await onRepo(s, "repo set codespaces secret", (a) =>
        CodespacesRepo.put(a, level.repoId, name, body),
      )
    ).created;
  }
  // Only a change of the value is a change of what the name holds, for auth's decision.
  const claim =
    change.value === undefined ? { write: true } : { write: true, name };
  const done = await onAccount(
    s,
    level,
    claim,
    "keys set codespaces secret",
    (k, scope, by) =>
      CodespacesClient.put(k, scope, name, {
        by,
        ...(change.value === undefined
          ? {}
          : { value: { value: change.value } }),
        ...(change.place === undefined ? {} : { place: change.place }),
        ...(change.visibility === undefined
          ? {}
          : { visibility: change.visibility }),
        ...(change.selected === undefined ? {} : { selected: change.selected }),
      }),
  );
  return done.created;
}

/** Delete one (1 or 2). */
export async function removeSecret(
  s: Services,
  level: Level,
  name: string,
): Promise<void> {
  if (level.kind === "repository") {
    await onRepo(s, "repo delete codespaces secret", (a) =>
      CodespacesRepo.remove(a, level.repoId, name),
    );
    return;
  }
  await onAccount(
    s,
    level,
    { write: true, name },
    "keys delete codespaces secret",
    (k, scope) => CodespacesClient.remove(k, scope, name),
  );
}

/** The most repositories a form names; past them, the API's selected_repositories routes. */
export const SELECTED_SHOWN = 100;

/** A secret's repositories at an account's level, by full name (3: claim, keys, the directory). */
export async function selectedRepos(
  s: Services,
  level: Extract<Level, { kind: "user" | "organization" }>,
  name: string,
): Promise<{ readonly totalCount: number; readonly names: readonly string[] }> {
  const r = await onAccount(
    s,
    level,
    { write: false },
    "keys codespaces secret repositories",
    (k, scope) => CodespacesClient.selected(k, scope, name, SELECTED_SHOWN, 0),
  );
  if (r.repoIds.length === 0) return { totalCount: r.totalCount, names: [] };
  s.budget.spend("directory selected repositories");
  const byId = await reposByIds(reads((await s.env()).directory), r.repoIds);
  return {
    totalCount: r.totalCount,
    names: r.repoIds.flatMap((id) => {
      const x = byId.get(id);
      return x === undefined ? [] : [`${x.owner}/${x.name}`];
    }),
  };
}

/**
 * Repositories typed one to a line, as ids (1, the directory), or the ones that aren't here. At an
 * organization's level, only its own.
 */
export async function reposNamed(
  s: Services,
  level: Extract<Level, { kind: "user" | "organization" }>,
  typed: readonly string[],
): Promise<
  { readonly ids: readonly number[] } | { readonly missing: readonly string[] }
> {
  if (typed.length === 0) return { ids: [] };
  const pairs = typed.slice(0, SELECTED_SHOWN).map((t) => {
    const [owner = "", repo = ""] = t
      .replace(/^https?:\/\/[^/]+\//, "")
      .split("/");
    return { typed: t, owner, name: repo };
  });
  s.budget.spend("directory repositories named");
  const found = await reposByNames(
    reads((await s.env()).directory),
    pairs.map((p) => ({ owner: p.owner, name: p.name })),
  );
  const missing: string[] = [];
  const ids: number[] = [];
  pairs.forEach((p, i) => {
    const r = found[i];
    if (
      r === undefined ||
      (level.kind === "organization" && r.ownerId !== level.accountId)
    )
      missing.push(p.typed);
    else ids.push(r.id);
  });
  return missing.length > 0 ? { missing } : { ids: [...new Set(ids)] };
}
