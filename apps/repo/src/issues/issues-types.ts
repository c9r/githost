// Issue types on issues (GitHub's): an issue carries its organization's type by id, and this
// repository holds a copy of the owner's list (issue_types_held, migration 15) to name it on every
// read without asking the Tenant. The copy is read again, one Tenant call, when a read would show a
// type and it's older than Issues.TYPES_HELD_MS, or when a write names a type it doesn't hold. So a
// rename or deletion shows within that time, and nothing fans out to an owner's repositories.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesSql from "./issues-sql.ts";

/** Read the owner's issue types again (1 subrequest), and hold them. */
async function readTypes(
  access: Repo.ContextAccess,
  now: number,
): Promise<void> {
  const { sql, storage, entity, ports } = access.context;
  const types = await ports.tenant.issueTypes(entity.tenantId);
  storage.transactionSync(() => IssuesSql.holdTypes(sql, types, now));
}

/**
 * Before a read: the held types read again when they're stale and an issue here carries one. At
 * most 1 subrequest, none for a repository whose issues carry no type.
 */
async function freshTypes(
  access: Repo.ContextAccess,
  now: number,
): Promise<void> {
  const { sql } = access.context;
  const at = IssuesSql.selectTypesReadAt(sql);
  if (at !== undefined && now - at < Issues.TYPES_HELD_MS) return;
  if (!IssuesSql.anyTyped(sql)) return;
  await readTypes(access, now);
}

/**
 * Before the issue page, whose picker lists them: the held types read again when they're stale,
 * whether or not an issue carries one. At most 1 subrequest, once a minute.
 */
async function pickerTypes(
  access: Repo.ContextAccess,
  now: number,
): Promise<void> {
  const at = IssuesSql.selectTypesReadAt(access.context.sql);
  if (at !== undefined && now - at < Issues.TYPES_HELD_MS) return;
  await readTypes(access, now);
}

/**
 * Before a write that names a type: the types read again unless the name is held and fresh, so a
 * type made a moment ago can be set. At most 1 subrequest; none when no type is named.
 */
async function typesFor(
  access: Repo.ContextAccess,
  name: Issues.TypeRef | null | undefined,
  now: number,
): Promise<void> {
  if (name === undefined || name === null) return;
  const { sql } = access.context;
  const at = IssuesSql.selectTypesReadAt(sql);
  const fresh = at !== undefined && now - at < Issues.TYPES_HELD_MS;
  if (fresh && IssuesSql.selectHeldType(sql, name) !== undefined) return;
  await readTypes(access, now);
}

/** The held, enabled type `name` names, or a 422 saying why it can't be set. */
function mustType(
  access: Repo.ContextAccess,
  name: Issues.TypeRef,
): Issues.TypeVal {
  const t = IssuesSql.selectHeldType(access.context.sql, name);
  if (t === undefined || !t.isEnabled)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        t === undefined
          ? "no issue type " +
            (typeof name === "number" ? String(name) : "named " + name) +
            " here: an organization's issue types are its own (GET /orgs/{org}/issue-types)"
          : "the issue type " + t.name + " is turned off",
    });
  return t;
}

export { freshTypes, pickerTypes, typesFor, mustType };
