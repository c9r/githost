// A Project's settings page (GitHub's Project settings: name, short description, README, then the
// Danger zone's visibility, close and delete), read and written for /orgs|/users/:x/projects/:n/settings.
// The Project decides who may (projects-ops.ts: an admin's, closing and reopening a writer's too);
// the page shows a reader nothing to change and 404s for one who can't see the Project.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the Project (1). A
// write: the directory's number (1), then one PATCH or DELETE (1), then a redirect; one that's refused
// reads the Project (1) and shows the page with what was typed.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { DirectoryProject } from "@githost/directory/project-reads";
import type { ProjectPatch, ProjectView } from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { formText } from "../form";
import { ownerProjectsPath } from "../format";

export interface SettingsPage {
  readonly view: ProjectView;
  /** The Project's path, `/orgs/:org/projects/:n` or `/users/:user/projects/:n`. */
  readonly base: string;
  /** The settings page's own path. */
  readonly here: string;
}

/** The Project's path under its owner's route. */
export const projectBase = (route: ProjectRoute, number: number): string =>
  `/${route.kind}/${encodeURIComponent(route.owner)}/projects/${String(number)}`;

const is404 = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404;

/** A save that was refused: why, and what was typed, so the page can give it back. */
export interface RefusedSave {
  readonly status: 409 | 422;
  readonly text: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  readonly readme: string | undefined;
  readonly project: DirectoryProject;
}

/**
 * The settings page's read; undefined when the route names no Project the viewer can see. After a
 * refused save (`refused`), the Project it already found.
 */
export async function settingsPage(
  s: Services,
  route: ProjectRoute,
  refused?: RefusedSave,
): Promise<SettingsPage | undefined> {
  const found = refused?.project ?? (await located(s, route));
  if (found === undefined) return undefined;
  try {
    const view = await onProject(s, "project", (a) =>
      ProjectsClient.get(a, found.id),
    );
    const base = projectBase(route, view.project.number);
    return { view, base, here: `${base}/settings` };
  } catch (e) {
    if (is404(e)) return undefined;
    throw e;
  }
}

/** What a settings form posts. */
export type SettingsAction =
  | "about"
  | "readme"
  | "visibility"
  | "state"
  | "template"
  | "delete";

const ACTIONS: ReadonlySet<string> = new Set<SettingsAction>([
  "about",
  "readme",
  "visibility",
  "state",
  "template",
  "delete",
]);

const NO_CHANGE: ProjectPatch = {
  title: null,
  shortDescription: null,
  readme: null,
  readmeWas: null,
  public: null,
  closed: null,
  template: null,
};

/** A form's text, its line endings made `\n`. */
const text = (form: FormData, key: string): string =>
  formText(form, key).replace(/\r\n?/g, "\n");

/** The settings' own address with what happened, carried across the redirect (lib/page.ts flash). */
const said = (
  here: string,
  kind: "done" | "failed",
  text: string,
  extra: Record<string, string> = {},
  hash = "",
): string =>
  `${here}?${new URLSearchParams({ ...extra, [kind]: text }).toString()}${hash}`;

/**
 * A settings form's write, then where to go: the settings again with what happened, or, once the
 * Project is deleted, its owner's Projects list. A refused save of something typed is answered with it
 * (RefusedSave), for the page to show again. Undefined when the route names no Project the viewer sees.
 */
export async function settingsWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | RefusedSave | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const here = `${base}/settings`;
  const form = await request.formData();
  const action = formText(form, "action");
  if (!ACTIONS.has(action)) return said(here, "failed", "Nothing was changed.");
  // What this person changed, null where they left it: an old tab puts back nobody else's change.
  const changed = (key: string): string | null =>
    form.has(`${key}_was`) && text(form, key) === text(form, `${key}_was`)
      ? null
      : text(form, key);
  const title = action === "about" ? changed("title") : null;
  const description = action === "about" ? changed("short_description") : null;
  const typed = action === "about" || action === "readme";
  const refuse = (status: 409 | 422, why: string): RefusedSave => ({
    status,
    text: why,
    title: title ?? undefined,
    description: description ?? undefined,
    readme: action === "readme" ? text(form, "readme") : undefined,
    project: found,
  });
  try {
    if (action === "delete") {
      // GitHub's: the Project's name, typed, says it's this one.
      const verify = formText(form, "verify").trim();
      if (verify !== formText(form, "expect").trim() || verify === "")
        return said(
          here,
          "failed",
          "Type the Project's name exactly to confirm. Nothing was deleted.",
          { confirm: "delete" },
          "#danger",
        );
      const was = await onProject(s, "project delete", (a) =>
        ProjectsClient.remove(a, found.id),
      );
      return said(
        ownerProjectsPath(route.kind, was.project.ownerLogin),
        "done",
        `${was.project.title} is deleted.`,
      );
    }
    const patch: ProjectPatch =
      action === "about"
        ? {
            ...NO_CHANGE,
            title: title?.trim() ?? null,
            shortDescription: description?.trim() ?? null,
          }
        : action === "readme"
          ? {
              ...NO_CHANGE,
              readme: text(form, "readme"),
              readmeWas: form.has("readme_was")
                ? text(form, "readme_was")
                : null,
            }
          : action === "visibility"
            ? { ...NO_CHANGE, public: form.get("public") === "true" }
            : action === "template"
              ? { ...NO_CHANGE, template: form.get("template") === "true" }
              : { ...NO_CHANGE, closed: form.get("closed") === "true" };
    if (action === "about") {
      if (title?.trim() === "")
        return refuse(422, "A Project needs a name. Nothing was saved.");
      if (title === null && description === null)
        return said(here, "done", "Nothing had changed.");
    }
    const now = await onProject(s, "project patch", (a) =>
      ProjectsClient.patch(a, found.id, patch),
    );
    const done =
      action === "visibility"
        ? `${now.title} is now ${now.public ? "public" : "private"}.`
        : action === "state"
          ? now.closedAt === null
            ? `${now.title} is open again.`
            : `${now.title} is closed.`
          : action === "template"
            ? now.template
              ? `${now.title} is a template: it's offered when someone makes a Project here.`
              : `${now.title} is no longer a template.`
            : "Saved.";
    return said(
      here,
      "done",
      done,
      {},
      action === "visibility" || action === "state" ? "#danger" : "",
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404) return undefined;
    if (e.status === 409)
      return refuse(
        409,
        "Someone changed the README while you were writing. Yours is still here, and theirs is below it: saving again replaces theirs.",
      );
    const why =
      e.status === 403
        ? "Only the Project's admins can change that."
        : `That didn't work: ${e.message}.`;
    return typed ? refuse(422, why) : said(here, "failed", why);
  }
}
