// Issue types (GitHub's /orgs/{org}/issue-types): an organization's owners keep the list; anyone
// the Tenant answers reads it, since a public repository's issues show their type to anyone.
// Each write is one transaction, audited as the caller's.
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit-acts.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as IssueTypes from "./issue-types.ts";
import * as IssueTypesSql from "./issue-types-sql.ts";

function refuse(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** Only an organization has issue types, as on GitHub. */
function requireOrg(context: Tenant.Context): void {
  if (context.entity.kind !== "Organization")
    refuse(404, "not-found", "Only an organization has issue types");
}

/** The list, oldest first; [] for a person's Tenant. */
function list(context: Tenant.Context): IssueTypes.Val[] {
  return context.entity.kind === "Organization"
    ? IssueTypesSql.selectAll(context.sql)
    : [];
}

function nameFree(
  context: Tenant.Context,
  name: string,
  except: number | null,
): void {
  if (IssueTypesSql.selectNamed(context.sql, name, except) !== undefined)
    refuse(
      422,
      "validation",
      "an issue type named " + name + " already exists",
    );
}

function create(
  access: Tenant.ContextAccess,
  save: IssueTypes.Save,
): IssueTypes.Val {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwnerOrAdmin(access);
  const now = Date.now();
  return AuditActs.byCaller(access, now, () => {
    nameFree(context, save.name, null);
    if (IssueTypesSql.count(context.sql) >= IssueTypes.MAX_ISSUE_TYPES)
      refuse(
        422,
        "validation",
        "an organization has at most " +
          String(IssueTypes.MAX_ISSUE_TYPES) +
          " issue types",
      );
    const id = IssueTypesSql.insert(context.sql, save, now);
    return (
      IssueTypesSql.selectOne(context.sql, id) ??
      refuse(500, "internal", "the issue type just made can't be read")
    );
  });
}

function replace(
  access: Tenant.ContextAccess,
  typeId: number,
  save: IssueTypes.Save,
): IssueTypes.Val {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwnerOrAdmin(access);
  const now = Date.now();
  return AuditActs.byCaller(access, now, () => {
    if (IssueTypesSql.selectOne(context.sql, typeId) === undefined)
      refuse(404, "not-found", "no issue type " + String(typeId));
    nameFree(context, save.name, typeId);
    IssueTypesSql.update(context.sql, typeId, save, now);
    return (
      IssueTypesSql.selectOne(context.sql, typeId) ??
      refuse(500, "internal", "the issue type just saved can't be read")
    );
  });
}

function remove(access: Tenant.ContextAccess, typeId: number): void {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwnerOrAdmin(access);
  AuditActs.byCaller(access, Date.now(), () => {
    if (IssueTypesSql.selectOne(context.sql, typeId) === undefined)
      refuse(404, "not-found", "no issue type " + String(typeId));
    IssueTypesSql.remove(context.sql, typeId);
  });
}

export { list, create, replace, remove };
