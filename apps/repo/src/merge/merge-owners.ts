// Code owners as the engine names them (CODEOWNERS' `@login`, `@owner/agent`, `@org/team`, or an
// email), resolved to ids. merge/compute asks the directory for every name in one batch, and the
// Tenant for the org's team slugs in one call; these pure functions say what to ask and fold the
// answers into Merge.Owners. Nothing is resolved in chunks: past either lookup's cap the owners
// read as erroneous, which the gate shows and which keeps the merge refused (fail closed).
import type { CodeOwners } from "@githost/engine/contract";
import type * as Directory from "../repo/directory-port.ts";
import { MAX_OWNER_NAMES } from "../repo/directory-port.ts";
import type * as Merge from "./merge.ts";

/** The Tenant's POST /reach/teams/which cap. */
const MAX_TEAM_SLUGS = 100;

const TOO_MANY =
  "code owners can't be resolved: CODEOWNERS names more than 100";

/**
 * A CODEOWNERS owner as the lookups take it: lowercased, without `@`; null for an email. The
 * engine names owners already without `@` and lowercased (crates/engine/src/owners.rs), CODEOWNERS
 * itself with it: both read the same.
 */
function nameOf(owner: string): string | null {
  const name = (owner.startsWith("@") ? owner.slice(1) : owner).toLowerCase();
  return name.length === 0 || name.includes("@") ? null : name;
}

/** Every distinct name the directory should look up, or null when there are too many. */
function namesToResolve(owners: CodeOwners): string[] | null {
  const names = new Set<string>();
  for (const set of owners.sets)
    for (const owner of set.owners) {
      const name = nameOf(owner);
      if (name !== null) names.add(name);
    }
  return names.size > MAX_OWNER_NAMES ? null : [...names];
}

/**
 * The team slugs to ask the Tenant for: `org/team` names whose org is the repository's owner, an
 * organization, and that the directory didn't find as an owned agent. Null when there are too many.
 */
function teamSlugs(
  names: readonly string[],
  found: Directory.CodeOwners,
): string[] | null {
  const owner = found.owner;
  if (owner === null || !owner.organization) return [];
  const prefix = owner.login.toLowerCase() + "/";
  const slugs = names
    .filter((n) => n.startsWith(prefix) && !found.ids.has(n))
    .map((n) => n.slice(prefix.length));
  return slugs.length > MAX_TEAM_SLUGS ? null : slugs;
}

/** Owners whose names couldn't all be looked up: the gate blocks on `error`. */
function unresolvable(owners: CodeOwners): Merge.Owners {
  return {
    file: owners.file,
    sets: [],
    truncated: false,
    error: TOO_MANY,
    unowned: 0,
    unownedSample: [],
  };
}

/** Fold the lookups into the stored owners. A name found nowhere is kept as unresolved. */
function resolveOwners(
  owners: CodeOwners,
  found: Directory.CodeOwners,
  teams: readonly { readonly slug: string; readonly teamId: number }[],
): Merge.Owners {
  const prefix =
    found.owner === null ? null : found.owner.login.toLowerCase() + "/";
  const teamIds = new Map(teams.map((t) => [t.slug.toLowerCase(), t.teamId]));
  const sets = owners.sets.map((set): Merge.OwnerSet => {
    const accounts: number[] = [];
    const teamsOf: number[] = [];
    const unresolved: string[] = [];
    for (const owner of set.owners) {
      const name = nameOf(owner);
      const id = name === null ? undefined : found.ids.get(name);
      const team =
        name === null || prefix === null || !name.startsWith(prefix)
          ? undefined
          : teamIds.get(name.slice(prefix.length));
      if (id !== undefined) accounts.push(id);
      else if (team !== undefined) teamsOf.push(team);
      else unresolved.push(owner);
    }
    return {
      pattern: set.pattern,
      names: set.owners,
      accounts,
      teams: teamsOf,
      unresolved,
      paths: set.paths ?? 0,
      sample: set.sample ?? [],
    };
  });
  return {
    file: owners.file,
    sets,
    truncated: owners.truncated,
    error: owners.error ?? null,
    unowned: owners.unowned ?? 0,
    unownedSample: owners.unowned_sample ?? [],
  };
}

export {
  MAX_TEAM_SLUGS,
  nameOf,
  namesToResolve,
  teamSlugs,
  unresolvable,
  resolveOwners,
};
