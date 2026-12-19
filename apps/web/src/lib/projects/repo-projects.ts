// A repository's Projects tab, read (program projects/design/projects-ux/VIEWS.md, "Routes"): its
// linked Projects as GitHub's tab lists them, each board one click away; a Project's folder is
// reached from its row, and the folder boards from one "Folders" line.
//
// Bounds, in subrequests, past the repository's 2: the caller's standing with the repository's
// owner (1, signed in and not the owner: whether its private Projects show), then the directory's
// page of linked Projects with both counts (1, one batch); beside them, the record's first page of
// project folders (1, for the Folders line) and, for a writer, what Link a project
// offers, those linked already first (1), and for who may make one, the owner's templates (1). At most 7; linking or unlinking adds the one write and redirects first. New project
// makes the Project at the owner's Tenant (1) and links it here (1), then redirects to it.

import type { AstroGlobal } from "astro";
import {
  linkChoices,
  listedProjects,
  ownerTemplates,
  type DirectoryProject,
  type LinkChoice,
  type ListPage,
} from "@githost/directory/project-reads";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as RecordClient from "@githost/repo/record-client";
import * as TenantClient from "@githost/repo/tenant";
import { viewerCan } from "../can";
import { failure } from "../collab-forms";
import { cursorAt, type CursorAt } from "../cursor-trail";
import { load } from "../page";
import { onRepo } from "../repo/collab";
import { repoPage, type FoundRepo } from "../repo/page";
import { boardPath, projectsPath } from "../record";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import {
  cursorOf,
  field,
  listHref,
  listSearch,
  makeProject,
  PROJECTS_LISTED,
  projectHref,
  sortOf,
  templateOf,
  TITLE_MAX,
  type ListSearch,
} from "./project-lists";

/** The tab's address for a search (none for the default, `is:open`). */
export const tabHref = (repo: string, text: string): string =>
  listHref(projectsPath(repo), text);

/** The most Projects Link a project offers before its field narrows them. */
export const LINKABLE_LISTED = 30;

/** The folder a Project is the board of, when it's in this repository: its path; else undefined. */
export function folderHere(
  p: DirectoryProject,
  repoId: number,
): string | undefined {
  if (p.folder === undefined) return undefined;
  const colon = p.folder.indexOf(":");
  if (colon < 0 || p.folder.slice(0, colon) !== String(repoId))
    return undefined;
  const path = p.folder.slice(colon + 1);
  return path === "" ? undefined : path;
}

export interface RepoProjectsTab {
  readonly name: string;
  readonly found: FoundRepo;
  readonly query: ListSearch;
  readonly at: CursorAt;
  readonly page: ListPage;
  /** The repository has project folders: the Folders line links their boards. */
  readonly folders: boolean;
  /** Where the folders' board is. */
  readonly foldersHref: string;
  /** For a writer, what Link a project offers: those linked, and the owner's open ones; else undefined. */
  readonly linkable: Linkable | undefined;
  /** The viewer may make Projects for the repository's owner (it, or not outside it): New project. */
  readonly canCreate: boolean;
  /** What New project can start from, for who may make one. */
  readonly templates: readonly DirectoryProject[];
  /** A refused link or New project, said on the page. */
  readonly refused: Refused | undefined;
}

/** A post the tab refused: which, and why in words (with what was typed, for New project). */
export interface Refused {
  readonly op: "link" | "unlink" | "create";
  readonly text: string;
  readonly title: string;
  readonly template: number | undefined;
}

export interface Linkable {
  /** The field's search ("" for none). */
  readonly q: string;
  readonly projects: readonly LinkChoice[];
  /** There are others past these, matching `q`. */
  readonly more: boolean;
}

/** Which private Projects the viewer sees: their own, and the owner's when not outside it. */
async function seenBy(
  s: Services,
  ownerId: number,
): Promise<{ viewerId: number | undefined; insideOf: number | undefined }> {
  const viewerId = s.viewerId ?? undefined;
  if (viewerId === undefined || viewerId === ownerId)
    return { viewerId, insideOf: undefined };
  const e = await s.env();
  const { standing } = await s.withSeal((on) => {
    s.budget.spend("tenant project standing");
    return TenantClient.standing(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: ownerId },
    );
  });
  return { viewerId, insideOf: standing === "outside" ? undefined : ownerId };
}

/** Link a project's post: the Project linked to this repository, or unlinked (one write), then back here. */
async function linked(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
  link: boolean,
): Promise<Response | string> {
  const id = Number(form.get("project"));
  if (!Number.isSafeInteger(id) || id <= 0)
    return `Choose a project to ${link ? "link" : "unlink"}.`;
  try {
    await onProject(Astro.locals.services, "project link repo", (a) =>
      ProjectsClient.linkRepo(a, id, found.repoId, link),
    );
  } catch (e) {
    // A refusal (not the Project's admin, or no such Project) is said; a fault fails the page.
    if (e instanceof HttpError && e.status < 500) return failure(e);
    throw e;
  }
  const title = field(form, "title", 200);
  const did = link ? "Linked" : "Unlinked";
  const done = title !== "" ? `${did} ${title}.` : `${did}.`;
  return Astro.redirect(
    `${projectsPath(name)}?${new URLSearchParams({ done })}`,
    303,
  );
}

/**
 * New project's post: the Project made at the repository owner's Tenant, as createProjectV2 makes
 * it (1), then linked to this repository (1), then the Project's page. A refused make says the
 * viewer can't create here; a made Project that won't link goes back to the tab saying so.
 */
async function created(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
): Promise<Response | string> {
  const title = field(form, "title", TITLE_MAX);
  const s = Astro.locals.services;
  // The directory's own name for the owner, from `owner/name` (RepoDetail's `owner` is optional).
  const full = found.detail.name;
  const owner = full.slice(0, full.indexOf("/"));
  const made = await makeProject(
    s,
    { id: found.view.repo.ownerId, login: owner },
    title,
    templateOf(form),
  );
  if (typeof made === "string") return made;
  try {
    await onProject(s, "project link repo", (a) =>
      ProjectsClient.linkRepo(a, made.id, found.repoId, true),
    );
  } catch (err) {
    if (!(err instanceof HttpError) || err.status >= 500) throw err;
    const failed = `Made ${title} (#${made.number}), but it isn't linked here: ${failure(err)}`;
    return Astro.redirect(
      `${projectsPath(name)}?${new URLSearchParams({ failed })}`,
      303,
    );
  }
  return Astro.redirect(projectHref(made), 303);
}

/** The tab's own keys; any other is the folders' board's (/projects was its address). */
const OWN = new Set(["query", "cursor", "trail", "link_q", "done", "failed"]);

/**
 * The tab's page, or the response it answers instead: the not-found page, a rename's redirect, a
 * link's, or the folders' board for an address that is the board's (its posts, or its view keys).
 */
export async function repoProjectsTab(
  Astro: AstroGlobal,
  name: string,
): Promise<RepoProjectsTab | Response> {
  const url = Astro.url;
  const post = Astro.request.method === "POST";
  const form = post ? await Astro.request.formData() : undefined;
  // The board's post goes on with its body (307); its address's keys move for good (301).
  const op = form?.get("op");
  if (form !== undefined && op !== "link" && op !== "unlink" && op !== "create")
    return Astro.redirect(`${boardPath(name)}${url.search}`, 307);
  if ([...url.searchParams.keys()].some((k) => !OWN.has(k)))
    return Astro.redirect(`${boardPath(name)}${url.search}`, 301);
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const s = Astro.locals.services;
  const canLink = viewerCan(found.detail, "contents:write");
  let refused: Refused | undefined;
  if (form !== undefined) {
    const create = op === "create";
    // Anyone signed in may ask to make one (the Tenant decides); linking is a writer's.
    if (create ? s.viewerId === null : !canLink) return Astro.rewrite("/404");
    const r = create
      ? await created(Astro, form, found, name)
      : await linked(Astro, form, found, name, op === "link");
    if (r instanceof Response) return r;
    refused = {
      op: create ? "create" : op === "unlink" ? "unlink" : "link",
      text: r,
      title: create ? field(form, "title", TITLE_MAX) : "",
      template: create ? templateOf(form) : undefined,
    };
  }
  const query = listSearch(url.searchParams.get("query"));
  const at = cursorAt(url);
  const linkQ = (url.searchParams.get("link_q") ?? "").trim().slice(0, 100);
  const ownerId = found.view.repo.ownerId;
  const data = await load(Astro, async () => {
    const dir = await s.directory();
    const [page, record] = await Promise.all([
      seenBy(s, ownerId).then(async (seen) => {
        s.budget.spend("directory repo projects");
        if (canLink) s.budget.spend("directory link choices");
        const listed = listedProjects(dir, { repo: found.repoId }, seen, {
          query: query.words,
          closed: query.closed,
          visibility: query.visibility,
          template: query.template,
          sort: sortOf(query),
          first: PROJECTS_LISTED,
          after: cursorOf(at),
        });
        const choices = canLink
          ? linkChoices(dir, { id: found.repoId, ownerId }, seen, {
              query: linkQ,
              first: LINKABLE_LISTED,
            })
          : undefined;
        const canCreate =
          seen.viewerId !== undefined &&
          (seen.viewerId === ownerId || seen.insideOf === ownerId);
        // Only an organization has templates: one the viewer is inside, and isn't.
        const offered = canCreate && seen.insideOf !== undefined;
        if (offered) s.budget.spend("directory templates");
        const [p, owned, templates] = await Promise.all([
          listed,
          choices,
          offered ? ownerTemplates(dir, ownerId, seen) : [],
        ]);
        return { p, owned, templates, canCreate };
      }),
      onRepo(s, "repo projects", (a) =>
        RecordClient.listProjects(a, found.repoId, "", null),
      ),
    ]);
    return { page, record };
  });
  if (data instanceof Response) return data;
  const { owned, templates, canCreate } = data.page;
  return {
    name,
    found,
    query,
    at,
    page: data.page.p,
    folders: data.record.projects.some((p) => p.path !== ""),
    foldersHref: boardPath(name),
    linkable: owned === undefined ? undefined : { q: linkQ, ...owned },
    canCreate,
    templates,
    refused,
  };
}
