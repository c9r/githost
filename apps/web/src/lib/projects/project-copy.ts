// Making a copy of a Project (GitHub's "Make a copy", copyProjectV2), for /orgs|/users/:x/projects/:n/copy:
// the form reads the Project; the write names the new owner in the directory and asks the Project to
// copy itself, whose new owner's Tenant numbers and makes the copy as the viewer. Then the copy's page.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), the Project (1). A write:
// the directory's number (1), the new owner by login (1), the copy (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import { accountByLogin } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { settingsPage, type SettingsPage } from "./project-settings";

/** The copy form's read: the Project, as its settings read it. */
export const copyPage = (
  s: Services,
  route: ProjectRoute,
): Promise<SettingsPage | undefined> => settingsPage(s, route);

/** The copy's own address, or the form again with why not. Undefined when there's no such Project. */
export async function copyWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const here = `/${route.kind}/${encodeURIComponent(route.owner)}/projects/${String(found.number)}/copy`;
  const form = await request.formData();
  const str = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const failed = (why: string): string =>
    `${here}?${new URLSearchParams({ failed: why, title: str("title"), owner: str("owner") }).toString()}`;
  const title = str("title");
  const login = str("owner").replace(/^@/, "");
  if (title === "") return failed("The copy needs a name. Nothing was made.");
  if (login === "") return failed("Name who owns the copy. Nothing was made.");
  s.budget.spend("directory account by login");
  const owner = await accountByLogin(await s.directory(), login);
  if (owner === undefined)
    return failed(`There's no account ${login}. Nothing was made.`);
  try {
    const made = await onProject(s, "project copy", (a) =>
      ProjectsClient.copy(a, found.id, {
        ownerId: owner.id,
        ownerLogin: owner.login,
        title,
        includeDrafts: form.get("drafts") === "on",
      }),
    );
    const kind = owner.type === "Organization" ? "orgs" : "users";
    return `/${kind}/${encodeURIComponent(made.ownerLogin)}/projects/${String(made.number)}`;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404 || e.status === 403)
      return failed(
        `You can't make Projects for ${owner.login}. Nothing was made.`,
      );
    return failed(`That didn't work: ${e.message}.`);
  }
}
