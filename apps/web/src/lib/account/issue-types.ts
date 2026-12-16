// An organization's issue types (GitHub's), as its Settings › Issue types page reads and changes
// them: the org's Tenant on the viewer's seal, which lets its owners write and anyone read. Each
// read or write is 1 subrequest.

import * as Tenant from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import { after } from "../collab-forms";
import { formText } from "../form";
import type { Services } from "../services/request";

/** A type as the page draws it. */
export type IssueType = Tenant.IssueTypes.Val;

/** The org's Tenant call `f`, on the viewer's seal, counted as `what`. */
function onTenant<T>(
  s: Services,
  what: string,
  f: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  return s.withSeal(async (on) => {
    s.budget.spend(what);
    return f({
      TenantDomain: (await s.env()).TenantDomain,
      token: on ?? undefined,
    });
  });
}

/** The org's issue types, oldest first. */
export function issueTypesOf(s: Services, orgId: number): Promise<IssueType[]> {
  return onTenant(s, "tenant issue types", (a) =>
    Tenant.issueTypes(a, { tenantId: orgId }),
  );
}

/** A form's type, as GitHub's body has it; a 422 saying what's wrong. */
function saveOf(form: FormData, enabled: boolean): Tenant.IssueTypes.Save {
  const description = formText(form, "description").trim();
  const color = formText(form, "color");
  const save = Tenant.IssueTypes.saveOf({
    name: formText(form, "name"),
    is_enabled: enabled,
    description: description === "" ? null : description,
    color: color === "" ? null : color,
  });
  if ("wrong" in save)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: save.wrong,
    });
  return save;
}

const typeIdOf = (form: FormData): number => {
  const id = Number(formText(form, "id"));
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "No such issue type.",
    });
  return id;
};

/**
 * One of the page's forms, and where to go after it (back to `here`, saying what happened): 1
 * subrequest. A refusal (a duplicate name, a 26th type, a viewer who isn't an owner) says why.
 */
export async function issueTypePost(
  s: Services,
  orgId: number,
  here: string,
  form: FormData,
): Promise<string> {
  try {
    return after(here, { done: await issueTypeAction(s, orgId, form) });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return after(here, { failed: e.message });
  }
}

/**
 * `create`, `edit` (replaced whole, as GitHub's PUT), `enable` or `disable` (the type as it is,
 * `is_enabled` changed), or `delete`. Answers what to say.
 */
async function issueTypeAction(
  s: Services,
  orgId: number,
  form: FormData,
): Promise<string> {
  const ref = { tenantId: orgId };
  const action = formText(form, "action");
  switch (action) {
    case "create": {
      const made = await onTenant(s, "tenant issue type create", (a) =>
        Tenant.createIssueType(a, ref, saveOf(form, true)),
      );
      return `${made.name} added.`;
    }
    case "edit":
    case "enable":
    case "disable": {
      const id = typeIdOf(form);
      const enabled =
        action === "edit"
          ? form.get("is_enabled") === "true"
          : action === "enable";
      const saved = await onTenant(s, "tenant issue type save", (a) =>
        Tenant.putIssueType(a, ref, id, saveOf(form, enabled)),
      );
      return action === "edit"
        ? `${saved.name} saved.`
        : `${saved.name} ${enabled ? "enabled" : "disabled"}.`;
    }
    case "delete": {
      const id = typeIdOf(form);
      await onTenant(s, "tenant issue type delete", (a) =>
        Tenant.deleteIssueType(a, ref, id),
      );
      return `${formText(form, "name", "The type")} deleted. Issues of that type have none now.`;
    }
    default:
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "Unknown action.",
      });
  }
}
