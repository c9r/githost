// A Project's settings page (GitHub's Project settings: name, short description, README, then the
// Danger zone's visibility, close and delete), read and written for /orgs|/users/:x/projects/:n/settings.
// The Project decides who may (projects-ops.ts: an admin's, closing and reopening a writer's too);
// the page shows a reader nothing to change and 404s for one who can't see the Project.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the Project (1). A
// write: the directory's number (1), then one PATCH or DELETE (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { ProjectPatch, ProjectView } from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { formText } from "../form";
import { orgPath, profilePath } from "../format";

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

/** The settings page's read; undefined when the route names no Project the viewer can see. */
export async function settingsPage(
  s: Services,
  route: ProjectRoute,
): Promise<SettingsPage | undefined> {
  const found = await located(s, route);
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
 * Project is deleted, its owner's page. Undefined when the route names no Project the viewer sees.
 */
export async function settingsWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const here = `${base}/settings`;
  const form = await request.formData();
  const action = formText(form, "action");
  if (!ACTIONS.has(action)) return said(here, "failed", "Nothing was changed.");
  const title = formText(form, "title").trim();
  try {
    if (action === "delete") {
      // GitHub's: the Project's name, typed, says it's this one.
      const typed = formText(form, "verify").trim();
      if (typed !== formText(form, "expect").trim() || typed === "")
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
      const owner = was.project.ownerLogin;
      const to = route.kind === "orgs" ? orgPath(owner) : profilePath(owner);
      return `${to}?${new URLSearchParams({ done: `${was.project.title} is deleted.` }).toString()}`;
    }
    const patch: ProjectPatch =
      action === "about"
        ? {
            ...NO_CHANGE,
            title,
            shortDescription: text(form, "short_description").trim(),
          }
        : action === "readme"
          ? { ...NO_CHANGE, readme: text(form, "readme") }
          : action === "visibility"
            ? { ...NO_CHANGE, public: form.get("public") === "true" }
            : action === "template"
              ? { ...NO_CHANGE, template: form.get("template") === "true" }
              : { ...NO_CHANGE, closed: form.get("closed") === "true" };
    if (action === "about" && title === "")
      return said(
        here,
        "failed",
        "A Project needs a name. Nothing was changed.",
      );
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
    const why =
      e.status === 403
        ? "Only the Project's admins can change that."
        : `That didn't work: ${e.message}.`;
    return said(here, "failed", why);
  }
}
