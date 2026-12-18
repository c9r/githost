// `GET /audit`: the Tenant's audit log, newest first: its own entries (who may reach what here) and
// the copies the objects it owns sent it (a repository's making, rules and bypasses, an account's
// tokens and agents; audit-copies.ts). Who reads it: the person whose Tenant it is, an org's owners,
// and a site administrator (api's S(api, admin)); nobody else, since it names everyone's access
// (program projects/platform/notebooks/audit-seen.md).
//
// Each entry comes with the names it needs, so no reader shows a number where GitHub shows a name:
// the names audit_names kept as they were then, and for what it never heard a name for (an agent,
// someone who was never a member here, a team) the name as now: accounts and agents in one directory
// read for the page (≤ 3 ids an entry, under MAX_NAMED), teams from this Tenant's own table.
//
// Bounds, in subrequests: 1 (the directory, once a page, only when a name is missing).
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { reads } from "@githost/directory/d1";
import { namedByIds } from "@githost/directory/read";
import * as ReachSql from "./reach/reach-sql.ts";
import * as TenantAuth from "./tenant-auth.ts";
import type * as Tenant from "./tenant.ts";
import { contract, intParam } from "./tenant-parse.ts";

/** A filter's word: a `what` or a `why`, which are short fixed words. */
const WORD = /^[a-z][a-z-]{0,39}$/;

/** The most ids one statement binds: Durable Object SQL's limit on parameters. */
const BIND_LIMIT = 100;

function wordParam(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  return WORD.test(v) ? v : contract(name + " is a short word, as role");
}

/** `?before=&limit=&what=&why=`: an owner's read, or a site administrator's. */
async function list(
  access: Tenant.ContextAccess,
  url: URL,
): Promise<Audit.Page> {
  if (!TenantAuth.isSiteAdmin(access)) TenantAuth.requireOwner(access, "read");
  const before = intParam(url, "before", 0);
  const limit = intParam(url, "limit", AuditSql.MAX_PAGE);
  if (before < 0) return contract("before is a seq, at least 1");
  if (limit < 1) return contract("limit is at least 1");
  const page = AuditSql.selectPage(access.context.sql, {
    before: before === 0 ? undefined : before,
    limit,
    what: wordParam(url, "what"),
    why: wordParam(url, "why"),
  });
  return { ...page, entries: await named(access.context, page.entries) };
}

/** `entries` with every account, agent and team they name given a name, as far as one exists. */
async function named(
  context: Tenant.Context,
  entries: readonly Audit.Listed[],
): Promise<Audit.Listed[]> {
  const unnamed = new Set<number>();
  const teams = new Set<number>();
  for (const l of entries) {
    for (const id of AuditSql.accountIds(l.entry))
      if (!l.names.some((n) => n.id === id)) unnamed.add(id);
    for (const id of AuditSql.teamIds(l.entry))
      if (!l.teams.some((n) => n.id === id)) teams.add(id);
  }
  const now = new Map<number, string>();
  if (unnamed.size > 0) {
    try {
      const found = await namedByIds(reads(context.env.directory), [
        ...unnamed,
      ]);
      for (const [id, a] of found.accounts) now.set(id, a.login);
      for (const [id, a] of found.agents) now.set(id, a.login);
    } catch (e) {
      // A page without some names beats no page: those read as their numbers.
      console.error("audit: the directory read for names failed", e);
    }
  }
  const slugs = new Map<number, string>();
  const ids = [...teams];
  for (let i = 0; i < ids.length; i += BIND_LIMIT)
    for (const t of ReachSql.teamsByIds(
      context.sql,
      ids.slice(i, i + BIND_LIMIT),
    ))
      slugs.set(t.teamId, t.slug);
  return entries.map((l) => ({
    ...l,
    names: [
      ...l.names,
      ...AuditSql.accountIds(l.entry).flatMap((id) => {
        const name = now.get(id);
        return name === undefined || l.names.some((n) => n.id === id)
          ? []
          : [{ id, name }];
      }),
    ].filter((n, i, all) => all.findIndex((m) => m.id === n.id) === i),
    teams: [
      ...l.teams,
      ...AuditSql.teamIds(l.entry).flatMap((id) => {
        const name = slugs.get(id);
        return name === undefined || l.teams.some((n) => n.id === id)
          ? []
          : [{ id, name }];
      }),
    ].filter((n, i, all) => all.findIndex((m) => m.id === n.id) === i),
  }));
}

export { list };
