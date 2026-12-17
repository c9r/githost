// A repository's Projects tab, read (program projects/design/projects-ux/VIEWS.md, "Routes"): its
// linked Projects as GitHub's tab lists them, each board one click away; a Project's folder is
// reached from its row, and the folder boards from one "Folders" line.
//
// Bounds, in subrequests, past the repository's 2: the caller's standing with the repository's
// owner (1, signed in and not the owner: whether its private Projects show), then the directory's
// page of linked Projects with both counts (1, one batch); beside them, the record's first page of
// project folders (1, for the Folders line) and, for a writer, the owner's Projects that Link a
// project offers (1). At most 6; linking adds the one write and redirects first. New project
// makes the Project at the owner's Tenant (1) and links it here (1), then redirects to it.

import type { AstroGlobal } from "astro";
import {
  ownerProjects,
  repoLinkedProjects,
  type DirectoryProject,
  type LinkedCursor,
  type LinkedPage,
} from "@githost/directory/project-reads";
import { HttpError } from "@githost/lib/http-error";
import type { ProjectVal } from "@githost/repo/projects";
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

/** A page of the tab: GitHub's is 30. */
export const PROJECTS_LISTED = 30;
/** The most of the owner's Projects Link a project offers before its field narrows them. */
export const LINKABLE_LISTED = 30;
/** The longest search the tab reads; longer is cut. */
const QUERY_MAX = 200;

/**
 * What the search box says, GitHub's way: `is:open` or `is:closed` picks the state (open when it
 * says neither), and the rest are words the title holds.
 */
export interface TabQuery {
  /** The box's value as written (`is:open` when the address gives none). */
  readonly text: string;
  readonly closed: boolean;
  /** The title words: the text without its `is:` qualifiers. */
  readonly words: string;
}

const IS = /(^|\s)is:(open|closed)(?=\s|$)/gi;

export function tabQuery(raw: string | null): TabQuery {
  const text = (raw ?? "is:open").trim().slice(0, QUERY_MAX);
  const states = [...text.matchAll(IS)].map((m) => (m[2] ?? "").toLowerCase());
  return {
    text,
    closed: states.at(-1) === "closed",
    words: text.replace(IS, " ").replace(/\s+/g, " ").trim(),
  };
}

/** The same search in the other state: its `is:` replaced, or put first. */
export function withState(q: TabQuery, closed: boolean): string {
  const is = closed ? "is:closed" : "is:open";
  return q.words === "" ? is : `${is} ${q.words}`;
}

/** The tab's address for a search (none for the default, `is:open`). */
export function tabHref(repo: string, text: string): string {
  const t = text.trim();
  return t === "" || t === "is:open"
    ? projectsPath(repo)
    : `${projectsPath(repo)}?${new URLSearchParams({ query: t })}`;
}

/** A Project's page: GitHub's, under its owner's kind. */
export const projectHref = (
  p: Pick<DirectoryProject, "ownerType" | "ownerLogin" | "number">,
): string =>
  `/${p.ownerType === "Organization" ? "orgs" : "users"}/${encodeURIComponent(p.ownerLogin)}/projects/${p.number}`;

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

/** A page's cursor as the address carries it: `<updatedAt>.<id>`. */
const CURSOR = /^(\d{1,15})\.(\d{1,13})$/;
const cursorOf = (at: CursorAt): LinkedCursor | undefined => {
  const m = CURSOR.exec(at.cursor ?? "");
  return m === null ? undefined : { updatedAt: Number(m[1]), id: Number(m[2]) };
};
export const cursorText = (c: LinkedCursor): string => `${c.updatedAt}.${c.id}`;

export interface RepoProjectsTab {
  readonly name: string;
  readonly found: FoundRepo;
  readonly query: TabQuery;
  readonly at: CursorAt;
  readonly page: LinkedPage;
  /** The repository has project folders: the Folders line links their boards. */
  readonly folders: boolean;
  /** Where the folders' board is. */
  readonly foldersHref: string;
  /** For a writer, the owner's open Projects Link a project offers; undefined for anyone else. */
  readonly linkable: Linkable | undefined;
  /** The viewer may make Projects for the repository's owner (it, or not outside it): New project. */
  readonly canCreate: boolean;
  /** A refused link or New project, said on the page. */
  readonly refused: Refused | undefined;
}

/** A post the tab refused: which, and why in words (with what was typed, for New project). */
export interface Refused {
  readonly op: "link" | "create";
  readonly text: string;
  readonly title: string;
}

/** A form's text field, trimmed and cut to `max`; "" when absent. */
const field = (form: FormData, key: string, max: number): string => {
  const v = form.get(key);
  return typeof v === "string" ? v.trim().slice(0, max) : "";
};

export interface Linkable {
  /** The field's search ("" for none). */
  readonly q: string;
  readonly projects: readonly DirectoryProject[];
  /** The owner's Projects past this page, matching `q`. */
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

/** The owner's Projects, newest first, that Link a project offers (1). */
async function linkableOf(s: Services, ownerId: number, q: string) {
  const dir = await s.directory();
  s.budget.spend("directory owner projects");
  return ownerProjects(dir, ownerId, {
    query: q,
    first: LINKABLE_LISTED,
    before: undefined,
  });
}

/** Link a project's post: the Project linked to this repository (one write), then back here. */
async function linked(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
): Promise<Response | string> {
  const id = Number(form.get("project"));
  if (!Number.isSafeInteger(id) || id <= 0) return "Choose a project to link.";
  try {
    await onProject(Astro.locals.services, "project link repo", (a) =>
      ProjectsClient.linkRepo(a, id, found.repoId, true),
    );
  } catch (e) {
    // A refusal (not the Project's admin, or no such Project) is said; a fault fails the page.
    if (e instanceof HttpError && e.status < 500) return failure(e);
    throw e;
  }
  const title = field(form, "title", 200);
  const done = title !== "" ? `Linked ${title}.` : "Linked.";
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
  const title = field(form, "title", 256);
  if (title === "") return "Give the project a name.";
  const s = Astro.locals.services;
  // The directory's own name for the owner, from `owner/name` (RepoDetail's `owner` is optional).
  const full = found.detail.name;
  const owner = full.slice(0, full.indexOf("/"));
  const e = await s.env();
  let made: ProjectVal;
  try {
    made = await s.withSeal((on) => {
      s.budget.spend("tenant create project");
      return TenantClient.createProject(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: found.view.repo.ownerId },
        { title, ownerLogin: owner },
      );
    });
  } catch (err) {
    // The Tenant answers 404 to anyone outside the owner, 403 where making is refused.
    if (err instanceof HttpError && (err.status === 403 || err.status === 404))
      return `You can't create projects for ${owner}.`;
    if (err instanceof HttpError && err.status < 500) return failure(err);
    throw err;
  }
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
  if (form !== undefined && op !== "link" && op !== "create")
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
      : await linked(Astro, form, found, name);
    if (r instanceof Response) return r;
    refused = {
      op: create ? "create" : "link",
      text: r,
      title: create ? field(form, "title", 256) : "",
    };
  }
  const query = tabQuery(url.searchParams.get("query"));
  const at = cursorAt(url);
  const linkQ = (url.searchParams.get("link_q") ?? "").trim().slice(0, 100);
  const ownerId = found.view.repo.ownerId;
  const data = await load(Astro, async () => {
    const dir = await s.directory();
    const [page, record, owned] = await Promise.all([
      seenBy(s, ownerId).then((seen) => {
        s.budget.spend("directory repo projects");
        return repoLinkedProjects(dir, found.repoId, seen, {
          query: query.words,
          closed: query.closed,
          first: PROJECTS_LISTED,
          after: cursorOf(at),
        }).then((p) => ({ p, seen }));
      }),
      onRepo(s, "repo projects", (a) =>
        RecordClient.listProjects(a, found.repoId, "", null),
      ),
      canLink ? linkableOf(s, ownerId, linkQ) : undefined,
    ]);
    return { page, record, owned };
  });
  if (data instanceof Response) return data;
  const { seen } = data.page;
  const visible = (p: DirectoryProject) =>
    p.public ||
    p.ownerId === seen.viewerId ||
    (seen.insideOf !== undefined && p.ownerId === seen.insideOf);
  return {
    name,
    found,
    query,
    at,
    page: data.page.p,
    folders: data.record.projects.some((p) => p.path !== ""),
    foldersHref: boardPath(name),
    linkable:
      data.owned === undefined
        ? undefined
        : {
            q: linkQ,
            projects: data.owned.projects.filter(
              (p) => !p.closed && visible(p),
            ),
            more: data.owned.more,
          },
    canCreate:
      seen.viewerId !== undefined &&
      (seen.viewerId === ownerId || seen.insideOf === ownerId),
    refused,
  };
}
