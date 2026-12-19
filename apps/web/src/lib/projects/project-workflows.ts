// A Project's workflows page (GitHub's Workflows: its built-in automations, each on or off with the
// Status it sets, auto-archive with its filter, and an auto-add per repository), read and written for
// /orgs|/users/:x/projects/:n/workflows. The Project decides who may change one (projects-ops.ts: an
// admin's); anyone who reads the Project sees them.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the workflows (1). A
// write: the directory's number (1), then one write (1), then a redirect; a new auto-add also names
// its repository in the directory (1).

import { HttpError } from "@githost/lib/http-error";
import { repoByName } from "@githost/directory/read";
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
/** A filter's length at most, as its inputs say. */
const TYPED_MAX = 1024;

/** What an auto-archive or auto-add form posts, done: the words for it, and the sheet it lands on. */
async function automation(
  s: Services,
  id: number,
  op: string,
  str: (k: string) => string,
): Promise<{ text: string; at: string } | { refused: string; at: string }> {
  const filter = str("filter").trim();
  const enabled = str("enabled") === "on";
  const n = NUMBER.test(str("number")) ? Number(str("number")) : 0;
  if (op === "archive") {
    await onProject(s, "project auto-archive", (a) =>
      ProjectsClient.setAutoArchive(a, id, { enabled, filter }),
    );
    return {
      text: `Auto-archive items is ${enabled ? "on" : "off"}.`,
      at: "auto-archive",
    };
  }
  if (op === "add-save" && n > 0) {
    const now = await onProject(s, "project auto-add", (a) =>
      ProjectsClient.patchAutoAdd(a, id, n, { enabled, filter }),
    );
    const w = now.autoAdds.find((x) => x.number === n);
    return {
      text: `Auto-add from ${w === undefined ? "it" : `${w.owner}/${w.repo}`} is ${enabled ? "on" : "off"}.`,
      at: `auto-add-${String(n)}`,
    };
  }
  if (op === "add-delete" && n > 0) {
    await onProject(s, "project auto-add", (a) =>
      ProjectsClient.deleteAutoAdd(a, id, n),
    );
    return {
      text: "Deleted the workflow. What it added stays.",
      at: "auto-add",
    };
  }
  if (op !== "add-new")
    return { refused: "Nothing was changed.", at: "auto-add" };
  const name = str("repo")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const [owner = "", repo = "", ...rest] = name.split("/");
  if (owner === "" || repo === "" || rest.length > 0)
    return {
      refused: "Name the repository as owner/name. Nothing was changed.",
      at: "auto-add",
    };
  const gone = {
    refused: `There's no repository ${name} you can read. Nothing was changed.`,
    at: "auto-add",
  };
  s.budget.spend("directory repository by name");
  const target = await repoByName(await s.directory(), owner, repo);
  if (target === undefined) return gone;
  try {
    await onProject(s, "project auto-add", (a) =>
      ProjectsClient.createAutoAdd(a, id, {
        repoId: target.id,
        owner: target.owner,
        repo: target.name,
        filter,
        enabled: true,
      }),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return gone;
    throw e;
  }
  return {
    text: `New issues and pull requests in ${target.owner}/${target.name} are added from now on.`,
    at: "auto-add",
  };
}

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
  const op = str("op");
  const enabled = str("enabled") === "on";
  // Back to the sheet it was about, which says what happened; refused, with what was typed.
  const back = (kind: "done" | "failed", text: string, at?: string): string => {
    const q = new URLSearchParams({ [kind]: text });
    if (at !== undefined) q.set("at", at);
    if (kind === "failed" && form.has("filter")) {
      q.set("filter", str("filter").slice(0, TYPED_MAX));
      if (form.has("repo")) q.set("repo", str("repo").slice(0, TYPED_MAX));
      if (enabled) q.set("enabled", "on");
    }
    return `${here}?${q.toString()}${at === undefined ? "" : `#${at}`}`;
  };
  const n = str("workflow");
  const number = str("number");
  if (op === "" && !NUMBER.test(n))
    return back("failed", "Nothing was changed.");
  const option = str("option");
  try {
    if (op !== "") {
      const did = await automation(s, found.id, op, str);
      return "text" in did
        ? back("done", did.text, did.at)
        : back("failed", did.refused, did.at);
    }
    const now = await onProject(s, "project workflow", (a) =>
      ProjectsClient.patchWorkflow(a, found.id, Number(n), {
        enabled,
        optionId: option === "" ? null : option,
      }),
    );
    const w = now.workflows.find((x) => x.number === Number(n));
    // What it does now, whichever of the two changed: "Item closed is on and sets Done."
    const sets = now.fields
      .flatMap((f) => f.options)
      .find((o) => o.id === w?.optionId)?.name;
    return back(
      "done",
      w === undefined
        ? "Saved."
        : `${w.name} is ${w.enabled ? "on" : "off"} and ${sets === undefined ? "sets nothing" : `sets ${sets}`}.`,
      `workflow-${n}`,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404) return undefined;
    return back(
      "failed",
      e.status === 403
        ? "Only the Project's admins can change its workflows."
        : `That didn't work: ${e.message}.`,
      op === ""
        ? `workflow-${n}`
        : op === "archive"
          ? "auto-archive"
          : op !== "add-new" && NUMBER.test(number)
            ? `auto-add-${number}`
            : "auto-add",
    );
  }
}
