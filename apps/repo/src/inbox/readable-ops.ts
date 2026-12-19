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

interface RoleCall {
  readonly tenantId: number;
  readonly repos: number[];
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
  const ids = [...new Set(rows.filter((id) => id !== null))];
  if (ids.length === 0) return { repos: new Set(), taken: rows.length };
  const { tenant } = context.ports;
  const tenants = await tenant.ofRepos(ids);
  const calls: RoleCall[] = [];
  const asked = new Set<number>();
  let taken = rows.length;
  for (const [i, repoId] of rows.entries()) {
    if (repoId === null || asked.has(repoId)) continue;
    const tenantId = tenants.get(repoId);
    if (tenantId === undefined) continue;
    let call = calls.find(
      (c) => c.tenantId === tenantId && c.repos.length < Reach.MAX_ROLES_REPOS,
    );
    if (call === undefined) {
      if (calls.length === MAX_ROLE_CALLS) {
        taken = i;
        break;
      }
      call = { tenantId, repos: [] };
      calls.push(call);
    }
    call.repos.push(repoId);
    asked.add(repoId);
  }
  const self = context.entity.accountId;
  const chain = ChainSql.select(context.sql);
  const answers = await Promise.all(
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
  ).catch((error: unknown) => {
    console.warn("inbox list: a Tenant's roles call failed", error);
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Couldn't check which repositories you can read; try again",
    });
  });
  return {
    repos: new Set(
      answers.flatMap((a) =>
        a.roles.flatMap((r) => (r.accountId === self ? [r.repoId] : [])),
      ),
    ),
    taken,
  };
}

export { readableAmong };
