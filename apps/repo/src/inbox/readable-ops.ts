// Which of a page's repositories the Inbox's owner reads now. The lists the Inbox keeps (watches,
// mutes) hold a repository's id, and a front names it as the directory has it today, so a page says
// only the repositories its owner has a role on, or that are public: asked as the page is read, from
// each repository's Tenant, where every way to a role is held.
import { HttpError } from "@githost/lib/http-error";
import * as Reach from "../tenant/reach/reach.ts";
import * as ChainSql from "./chain/chain-sql.ts";
import type * as Ctx from "./inbox-context.ts";
import { MAX_ROLE_CALLS } from "./inbox-routes.ts";

/** What a page may say of the repositories its rows are in. */
interface Readable {
  /** The repositories the owner reads, of the rows taken. */
  readonly repos: ReadonlySet<number>;
  /** The rows the calls reached, from the first: the page ends there, and the next starts after. */
  readonly taken: number;
}

/** What the calls found of each repository: read, not read, or its Tenant didn't answer. */
type Access = "read" | "unreadable" | "unchecked";

interface Asked {
  /** By repository; one the directory gives no Tenant is in none (it's gone). */
  readonly access: ReadonlyMap<number, Access>;
  /** The rows the calls reached, from the first, which is always reached. */
  readonly taken: number;
}

interface RoleCall {
  readonly tenantId: number;
  readonly repos: number[];
}

/**
 * What the owner's access is to each repository a page's rows name, in their order: at most
 * `most` Tenant calls (MAX_ROLE_CALLS unless the caller's budget is smaller), so the page ends before
 * the row that would need one more. A first row that needs more than that alone is taken, and what it
 * couldn't ask is `unchecked`.
 */
async function accessAmong(
  context: Ctx.Context,
  rows: readonly (readonly number[])[],
  most: number = MAX_ROLE_CALLS,
): Promise<Asked> {
  const ids = [...new Set(rows.flat())];
  if (ids.length === 0) return { access: new Map(), taken: rows.length };
  const { tenant } = context.ports;
  const tenants = await tenant.ofRepos(ids);
  const calls: RoleCall[] = [];
  const access = new Map<number, Access>();
  /** Puts a repository in a call; false when that takes one call too many. */
  const ask = (repoId: number): boolean => {
    const tenantId = tenants.get(repoId);
    if (tenantId === undefined || access.has(repoId)) return true;
    let call = calls.find(
      (c) => c.tenantId === tenantId && c.repos.length < Reach.MAX_ROLES_REPOS,
    );
    if (call === undefined && calls.length < most) {
      call = { tenantId, repos: [] };
      calls.push(call);
    }
    access.set(repoId, "unchecked");
    call?.repos.push(repoId);
    return call !== undefined;
  };
  let taken = rows.length;
  for (const [i, row] of rows.entries()) {
    const fits = row.map(ask).every(Boolean);
    if (!fits && i > 0) {
      taken = i;
      break;
    }
  }
  const self = context.entity.accountId;
  const chain = ChainSql.select(context.sql);
  const answers = await Promise.allSettled(
    calls.map((c) =>
      tenant.roles(c.tenantId, {
        repos: c.repos,
        accounts: [self],
        // An agent reads what everyone above it does, at most.
        ...(chain === undefined
          ? {}
          : {
              chains: [{ accountId: self, chain: ChainSql.linksOf(chain) }],
            }),
      }),
    ),
  );
  for (const [i, answer] of answers.entries()) {
    if (answer.status === "rejected") {
      console.warn("inbox list: a Tenant's roles call failed", answer.reason);
      continue;
    }
    for (const repoId of calls[i]?.repos ?? [])
      access.set(repoId, "unreadable");
    for (const r of answer.value.roles)
      if (r.accountId === self) access.set(r.repoId, "read");
  }
  return { access, taken };
}

/**
 * The repositories the owner reads among a page's rows, in their order (null: a row in none, or one
 * not asked about). A repository the directory gives no Tenant is left out. Throws 503 when a
 * Tenant doesn't answer: the page fails rather than say less than it should, or more.
 */
async function readableAmong(
  context: Ctx.Context,
  rows: readonly (number | null)[],
): Promise<Readable> {
  const { access, taken } = await accessAmong(
    context,
    rows.map((id) => (id === null ? [] : [id])),
  );
  const reached = new Set(rows.slice(0, taken));
  const repos = new Set<number>();
  for (const [repoId, a] of access) {
    if (a === "unchecked" && reached.has(repoId))
      throw new HttpError({
        status: 503,
        type: "unavailable",
        message: "Couldn't check which repositories you can read; try again",
      });
    if (a === "read") repos.add(repoId);
  }
  return { repos, taken };
}

export type { Access };
export { accessAmong, readableAmong };
