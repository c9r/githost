// owners_told (migrations/org-owners): what the directory has been told of this organization's owners.
import type { SqlStorage } from "@cloudflare/workers-types";
import { MAX_LOOKUP } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/org-owners/0001-org-owners.sql";

const ownersMigrations: readonly Migration[] = [
  { aspect: "org-owners", version: 1, name: "org-owners", sql: migration0001 },
];

type Told = {
  readonly changed: number;
  readonly told: number;
  readonly at: number;
};

function selectTold(sql: SqlStorage): Told {
  return sql.exec<Told>("SELECT changed, told, at FROM owners_told").one();
}

/** A telling starts: its time, after every one before it, whatever the clock says. */
function startTelling(sql: SqlStorage, now: number): Told {
  return sql
    .exec<Told>(
      "UPDATE owners_told SET at = MAX(?, at + 1) RETURNING changed, told, at",
      now,
    )
    .one();
}

/** The directory has the owners as they were at `changed`. */
function setTold(sql: SqlStorage, changed: number): void {
  sql
    .exec(
      "UPDATE owners_told SET told = ? WHERE told < ? RETURNING told",
      changed,
      changed,
    )
    .toArray();
}

/**
 * The owners' ids, lowest first, at most MAX_LOOKUP (members_by_role: one row each): as many as the
 * directory judges at once (ownersWhoAct), so the rows a use reads don't grow with its owners. An
 * organization with more is judged, and told, by these. What that moves, for whoever raises it: an
 * owner may be refused leaving or demotion as the last who can act (requireAnother) while one past
 * the 100th still can, which refuses and so is safe; an administrator names an owner (nameOwner)
 * judged by these alone, as the directory already judged; and the directory's copy lists only these,
 * so ownedAlone misses the organization for an owner past them, which an organization with that
 * many owners never needs.
 */
function selectOwnerIds(sql: SqlStorage): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM members WHERE role = 'owner' ORDER BY account_id LIMIT ?",
      MAX_LOOKUP,
    )
    .toArray()
    .map((r) => r.accountId);
}

export {
  ownersMigrations as migrations,
  selectOwnerIds,
  selectTold,
  setTold,
  startTelling,
};
