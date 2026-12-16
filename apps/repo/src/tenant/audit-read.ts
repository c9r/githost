// `GET /audit`: the Tenant's audit log, newest first: its own entries (who may reach what here) and
// the copies the objects it owns sent it (a repository's making, rules and bypasses, an account's
// tokens and agents; audit-copies.ts). Who reads it: the person whose Tenant it is, an org's owners,
// and a site administrator (api's S(api, admin)); nobody else, since it names everyone's access
// (program projects/platform/notebooks/audit-seen.md).
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as TenantAuth from "./tenant-auth.ts";
import type * as Tenant from "./tenant.ts";
import { contract, intParam } from "./tenant-parse.ts";

/** A filter's word: a `what` or a `why`, which are short fixed words. */
const WORD = /^[a-z][a-z-]{0,39}$/;

function wordParam(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  return WORD.test(v) ? v : contract(name + " is a short word, as role");
}

/** `?before=&limit=&what=&why=`: an owner's read, or a site administrator's. */
function list(access: Tenant.ContextAccess, url: URL): Audit.Page {
  if (!TenantAuth.isSiteAdmin(access)) TenantAuth.requireOwner(access, "read");
  const before = intParam(url, "before", 0);
  const limit = intParam(url, "limit", AuditSql.MAX_PAGE);
  if (before < 0) return contract("before is a seq, at least 1");
  if (limit < 1) return contract("limit is at least 1");
  return AuditSql.selectPage(access.context.sql, {
    before: before === 0 ? undefined : before,
    limit,
    what: wordParam(url, "what"),
    why: wordParam(url, "why"),
  });
}

export { list };
