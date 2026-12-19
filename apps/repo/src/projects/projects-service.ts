// RepoService's `/projects/restore`: a Project from a backup, numbered in the directory as it was and
// begun in its new object (projects-restore.ts). Here because no object of the Project's exists until
// the directory has given it an id. The rest of a restore goes to that object itself.
//
// - `POST /projects/restore` {manifest}, at most MANIFEST_BYTES, on S(api, admin) → 201 {id, restore}:
//   the owner (1) and the number (1) from the directory, the new object (1); one that refuses gives
//   the number back (1). 404 no such owner; 409 the owner has a Project by that number, which is left
//   as it is.
import { reads } from "@githost/directory/d1";
import {
  claimProjectNumber,
  releaseProject,
} from "@githost/directory/projects";
import { accountsByLoginsQuery, primary } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { requireAdministrator } from "./projects-export.ts";
import * as ProjectsRestore from "./projects-restore.ts";
import { projectName } from "./projects.ts";

/** The most a manifest may be: a Project's is its tables' names and columns. */
const MANIFEST_BYTES = 1 << 20;

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

async function readManifest(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MANIFEST_BYTES)
    return refuse(413, "validation", "the manifest is too large");
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && "manifest" in body)
      return body.manifest;
  } catch {
    // Refused below, as any other body that isn't one.
  }
  return refuse(400, "validation", "a restore starts with {manifest}");
}

async function routeProjectsService(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireAdministrator(await getAuthClaims(request, { keys, self: "repo" }));
  const [what, rest] = nextPathSegment(routing.path);
  if (what !== "restore" || !isPathEnd(rest) || request.method !== "POST")
    return refuse(404, "not-found", "Not Found");
  const manifest = await readManifest(request);
  const project = ProjectsRestore.projectOf(manifest);
  const directory = reads(env.directory);
  const [accounts] = await primary(directory, [
    accountsByLoginsQuery([project.owner]),
  ] as const);
  const account = accounts[0];
  // The directory's accounts are people and organizations; agents are listed apart.
  if (account === undefined || account.retired_at !== null)
    return refuse(404, "not-found", "no such user or organization");
  const writer = { reads: directory, expected: DIRECTORY_MIGRATIONS.length };
  const claimed = await claimProjectNumber(writer, {
    ownerId: account.id,
    number: project.number,
    title: project.title,
    createdAt: project.createdAt,
  });
  if (claimed === undefined)
    return refuse(
      409,
      "number-taken",
      `the owner has a Project ${String(project.number)} here already: it's left as it is`,
    );
  const body: ProjectsRestore.RestoreStart = {
    id: claimed.id,
    owner: { id: account.id, login: account.login, type: account.type },
    manifest,
  };
  const started = await env.ProjectDomain.getByName(
    projectName(claimed.id),
  ).fetch("https://repo/restore", {
    method: "POST",
    headers: {
      Authorization: request.headers.get("Authorization") ?? "",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!started.ok) {
    await releaseProject(writer, claimed.id);
    throw await fromHttpErrorResponse(started);
  }
  const { id } = await started.json<{ id: string }>();
  return Response.json({ id: claimed.id, restore: id }, { status: 201 });
}

export { routeProjectsService };
