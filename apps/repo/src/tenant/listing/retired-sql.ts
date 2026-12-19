// agent_retired (migrations/listing-retired): the retired agents that said something, by when each last
// spoke. It holds only their order: a row is read with its account (directory) and its status, which
// both stay when an agent retires.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import type * as Listing from "./listing.ts";

/**
 * Its place in the order, from what's kept now: as it retires, and when one of its statuses is removed.
 * None for an agent that isn't retired, or with nothing said that's still there.
 */
function place(sql: SqlStorage, accountId: number): void {
  remove(sql, accountId);
  sql
    .exec(
      "INSERT INTO agent_retired (account_id, status_id, said_at) " +
        "SELECT s.agent_id, s.seq, s.at FROM accounts a CROSS JOIN status s " +
        "WHERE a.account_id = ? AND a.kind = 'Bot' AND a.retired_at IS NOT NULL " +
        "AND s.agent_id = a.account_id AND s.removed_at IS NULL ORDER BY s.seq DESC LIMIT 1 " +
        "RETURNING account_id",
      accountId,
    )
    .toArray();
}

function remove(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM agent_retired WHERE account_id = ? RETURNING account_id",
      accountId,
    )
    .toArray();
}

type Row = {
  readonly accountId: number;
  readonly login: string;
  readonly name: string;
  readonly chain: string | null;
  readonly retiredAt: number;
  readonly revokedAt: number | null;
  readonly statusId: number;
  readonly text: string;
  readonly repoId: number | null;
  readonly repo: string | null;
  readonly number: number | null;
  readonly path: string | null;
  readonly at: number;
};

/** A directory chain, creator first; none when it's missing or unreadable. */
function chainOf(text: string | null): number[] {
  if (text === null) return [];
  try {
    const chain: unknown = JSON.parse(text);
    return Array.isArray(chain)
      ? chain.filter((id): id is number => Number.isSafeInteger(id))
      : [];
  } catch {
    return [];
  }
}

/** As the listing answers a live one: nothing runs, stops or spends, and its last words stand. */
function fromRow(ownerId: number, r: Row): Listing.Row {
  const chain = chainOf(r.chain);
  const last = chain.at(-1);
  const path = CreatorPath.creatorPath(ownerId, chain, r.accountId, isAgentId);
  return {
    accountId: r.accountId,
    login: r.login.split("/").at(-1) ?? r.login,
    name: r.name,
    createdAt: null,
    path,
    depth: CreatorPath.depthOf(path),
    creatorId: chain[0] ?? null,
    headId: last === undefined || isAgentId(last) ? null : last,
    created: 0,
    revokedAt: r.revokedAt,
    retiredAt: r.retiredAt,
    run: { state: "none", since: null, session: null },
    goal: null,
    held: null,
    stop: null,
    incident: null,
    spend: null,
    choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
    machine: null,
    status: {
      id: r.statusId,
      text: r.text,
      issue:
        r.repo === null || r.repoId === null
          ? null
          : r.number !== null
            ? { repo: r.repo, repoId: r.repoId, number: r.number }
            : { repo: r.repo, repoId: r.repoId, path: r.path ?? "" },
      at: r.at,
    },
    changedAt: r.retiredAt,
    saidAt: r.at,
    readyForYou: false,
  };
}

/** The next `limit` before (`at`, `id`), newest first: one index range, then each one's account and status. */
function page(
  sql: SqlStorage,
  ownerId: number,
  before: { readonly at: number; readonly id: number },
  limit: number,
): Listing.Row[] {
  return sql
    .exec<Row>(
      "SELECT r.account_id AS accountId, a.login, a.name, a.chain, a.retired_at AS retiredAt, " +
        "a.revoked_at AS revokedAt, s.seq AS statusId, s.text, s.issue_repo_id AS repoId, " +
        "s.issue_repo AS repo, s.issue_number AS number, s.issue_path AS path, r.said_at AS at " +
        "FROM agent_retired r INDEXED BY agent_retired_said " +
        "CROSS JOIN accounts a ON a.account_id = r.account_id " +
        "CROSS JOIN status s ON s.seq = r.status_id " +
        "WHERE (r.said_at, r.account_id) < (?, ?) " +
        "ORDER BY r.said_at DESC, r.account_id DESC LIMIT ?",
      before.at,
      before.id,
      limit,
    )
    .toArray()
    .map((r) => fromRow(ownerId, r));
}

export { chainOf, page, place, remove };
