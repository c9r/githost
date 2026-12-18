// A Project's workflows page (GitHub's Workflows: its built-in automations, each on or off with the
// Status it sets), read and written for /orgs|/users/:x/projects/:n/workflows. The Project decides
// who may change one (projects-ops.ts: an admin's); anyone who reads the Project sees them.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the workflows (1). A
// write: the directory's number (1), then one PATCH (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { FramedWorkflows } from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

export interface WorkflowsPage {
  readonly read: FramedWorkflows;
  readonly base: string;
  readonly here: string;
}

/** The page's read; undefined when the route names no Project the viewer can see. */
export async function workflowsPage(
  s: Services,
  route: ProjectRoute,
): Promise<WorkflowsPage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  try {
    const read = await onProject(s, "project workflows", (a) =>
      ProjectsClient.workflows(a, found.id),
    );
    const base = projectBase(route, read.project.number);
    return { read, base, here: `${base}/workflows` };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

const NUMBER = /^[1-9]\d{0,3}$/;

/** A workflow's form: its Status and on or off, saved together; then the page again with what happened. */
export async function workflowsWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const here = `${projectBase(route, found.number)}/workflows`;
  const form = await request.formData();
  const str = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const back = (kind: "done" | "failed", text: string, n?: string): string =>
    `${here}?${new URLSearchParams({ [kind]: text }).toString()}${n === undefined ? "" : `#workflow-${n}`}`;
  const n = str("workflow");
  if (!NUMBER.test(n)) return back("failed", "Nothing was changed.");
  const option = str("option");
  const enabled = str("enabled") === "on";
  try {
    const now = await onProject(s, "project workflow", (a) =>
      ProjectsClient.patchWorkflow(a, found.id, Number(n), {
        enabled,
        optionId: option === "" ? null : option,
      }),
    );
    const w = now.workflows.find((x) => x.number === Number(n));
    return back(
      "done",
      w === undefined ? "Saved." : `${w.name} is ${w.enabled ? "on" : "off"}.`,
      n,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404) return undefined;
    return back(
      "failed",
      e.status === 403
        ? "Only the Project's admins can change its workflows."
        : `That didn't work: ${e.message}.`,
      n,
    );
  }
}
