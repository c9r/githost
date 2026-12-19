// Who can reach a Project (GitHub's Manage access), read and written for
// /orgs|/users/:x/projects/:n/settings/access: the base role every member of its organization has,
// and the people and agents given a role on the Project itself. An admin's, as the Project decides
// (projects-ops.ts); anyone else who sees the Project is told so.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), the Project's access (1).
// A write: the directory's number (1), the account by login (1), one PUT (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  FramedAccess,
  ProjectPerson,
  ProjectRole,
} from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

export interface AccessPage {
  /** Null for a viewer who isn't one of its admins. */
  readonly read: FramedAccess | null;
  readonly base: string;
  readonly here: string;
}

/** GitHub's Project roles, as the page says them. */
export const ROLES: readonly {
  readonly key: ProjectRole;
  readonly label: string;
  readonly hint: string;
}[] = [
  { key: "read", label: "Read", hint: "Can see the Project." },
  {
    key: "write",
    label: "Write",
    hint: "Can also change its items, fields and views.",
  },
  {
    key: "admin",
    label: "Admin",
    hint: "Can also change its settings, and who can use it.",
  },
];

const roleOf = (v: string): ProjectRole | undefined =>
  ROLES.find((r) => r.key === v)?.key;

const labelOf = (role: ProjectRole): string =>
  ROLES.find((r) => r.key === role)?.label ?? role;

export async function accessPage(
  s: Services,
  route: ProjectRoute,
): Promise<AccessPage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const here = `${base}/settings/access`;
  try {
    const read = await onProject(s, "project access", (a) =>
      ProjectsClient.access(a, found.id),
    );
    return { read, base, here };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status === 404) return undefined;
    if (e.status === 403) return { read: null, base, here };
    throw e;
  }
}

/** The person or agent a login names; an agent's is `owner/name`. */
async function named(
  s: Services,
  login: string,
): Promise<ProjectPerson | undefined> {
  s.budget.spend("directory account by login");
  const directory = await s.directory();
  if (login.includes("/")) {
    const agent = (await agentsByLogins(directory, [login])).get(
      login.toLowerCase(),
    );
    return agent === undefined
      ? undefined
      : { id: agent.id, login: agent.login, type: "Bot" };
  }
  const a = await accountByLogin(directory, login);
  return a === undefined || a.type === "Organization"
    ? undefined
    : { id: a.id, login: a.login, type: "User" };
}

/** One access form done; then the page again with what happened. */
export async function accessWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const here = `${projectBase(route, found.number)}/settings/access`;
  const form = await request.formData();
  const str = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const back = (kind: "done" | "failed", text: string): string =>
    `${here}?${new URLSearchParams({ [kind]: text }).toString()}`;
  const action = str("action");
  const role = roleOf(str("role"));
  try {
    if (action === "base") {
      if (role === undefined && str("role") !== "none")
        return back("failed", "Nothing was changed.");
      const now = await onProject(s, "project base role", (a) =>
        ProjectsClient.setBaseRole(a, found.id, role ?? "none"),
      );
      const org = now.project.ownerLogin;
      return back(
        "done",
        role === undefined
          ? `Being a member of ${org} no longer gives anyone a role here.`
          : `Every member of ${org} ${role === "read" ? "can read it" : role === "write" ? "can write to it" : "is an admin of it"}.`,
      );
    }
    const login = str("login").replace(/^@/, "");
    if (login === "") return back("failed", "Name the user or agent.");
    if (action !== "remove" && (action !== "add" || role === undefined))
      return back("failed", "Nothing was changed.");
    const person = await named(s, login);
    if (person === undefined)
      return back(
        "failed",
        `There's no user or agent ${login}. Nothing was changed.`,
      );
    await onProject(s, "project collaborators", (a) =>
      ProjectsClient.updateCollaborators(a, found.id, [
        {
          person,
          role: action === "remove" || role === undefined ? "none" : role,
        },
      ]),
    );
    return back(
      "done",
      action === "remove" || role === undefined
        ? `${person.login} has no role of their own here anymore.`
        : `${person.login} has the ${labelOf(role)} role here.`,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404) return undefined;
    return back(
      "failed",
      e.status === 403
        ? "Only the Project's admins change who can use it."
        : `That didn't work: ${e.message}.`,
    );
  }
}
